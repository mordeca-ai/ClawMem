/**
 * llm.ts - LLM abstraction layer for QMD using node-llama-cpp
 *
 * Provides embeddings, text generation, and reranking using local GGUF models.
 * Embeddings can use a remote server (CLAWMEM_EMBED_URL), cloud API, or local node-llama-cpp fallback.
 */

// node-llama-cpp is loaded lazily to avoid ~630ms import cost when all
// operations route to remote GPU servers. Only loaded if a local fallback
// is actually needed (GPU server down).
let _nodeLlamaCpp: typeof import("node-llama-cpp") | null = null;
async function getNodeLlamaCpp() {
  if (!_nodeLlamaCpp) {
    _nodeLlamaCpp = await import("node-llama-cpp");
  }
  return _nodeLlamaCpp;
}

import {
  EMBED_CHARS_PER_TOKEN,
  EMBED_CONTEXT_PROBE_TIMEOUT_MS,
  FALLBACK_EMBED_CONTEXT_TOKENS,
} from "./limits.ts";

// Re-export type aliases for internal use (structural, no runtime cost)
type Llama = any;
type LlamaModel = any;
type LlamaEmbeddingContext = any;
type LlamaToken = any;

import { homedir } from "os";
import { join } from "path";
import { existsSync, mkdirSync } from "fs";
import { modelFetch, modelHeld } from "./model-hold.ts";

// =============================================================================
// Embedding Formatting Functions
// =============================================================================

/**
 * Format a query for embedding.
 * Uses task prefix format for embedding models.
 */
export function formatQueryForEmbedding(query: string): string {
  return `task: search result | query: ${query}`;
}

/**
 * Format a document for embedding.
 * Uses title + text format for embedding models.
 */
export function formatDocForEmbedding(text: string, title?: string): string {
  return `title: ${title || "none"} | text: ${text}`;
}

// =============================================================================
// Types
// =============================================================================

/**
 * Token with log probability
 */
export type TokenLogProb = {
  token: string;
  logprob: number;
};

/**
 * Embedding result
 */
export type EmbeddingResult = {
  embedding: number[];
  model: string;
  /** Which arm PRODUCED this vector (master-harness-vn4rz.44): the remote base URL actually
   *  fetched, or LOCAL_EMBED_ARM_LABEL for the in-process fallback. Carried into vector writes so
   *  the write fence names the real culprit — CLAWMEM_EMBED_URL can be set while the local arm
   *  (cooldown fallback) produced the vector. Optional: absent = unreported, never guessed. */
  endpoint?: string;
  /** The EXACT text the producing arm handed to the model — after that arm's own
   *  truncation (master-harness-5n0ew). The embed-input fingerprint is computed from this,
   *  never from the pre-truncation request, so it attests what the vector represents.
   *  Optional: absent = the arm sent the request unchanged. */
  input?: string;
};

/** Operator-facing identity of the in-process node-llama-cpp embed arm. */
export const LOCAL_EMBED_ARM_LABEL = "the local in-process embedder";
/** Used when a vector write did not report its producing arm — honest, not inferred from env. */
export const UNREPORTED_EMBED_ARM_LABEL = "an unreported embed arm";

/** Fallback when a GGUF does not report its training context. */
const LOCAL_EMBED_DEFAULT_CONTEXT = 2048;

/**
 * Options for the in-process embedding context (master-harness-5n0ew).
 *
 * batchSize MUST equal contextSize. Embedding models attend BIDIRECTIONALLY and pool over
 * the whole sequence, so the entire input has to be evaluated in ONE batch — the same
 * reason llama-server needs `-ub == -b` for embeddings. node-llama-cpp's default batch
 * size is 512, so an unconfigured context silently evaluated any >512-token input in
 * 512-token slices and returned a vector for which the slices never attended to each
 * other. Measured on the live vault: stored in-process vectors reproduced at cos 1.0000
 * by the default context, and diverged from the same model served whole by ollama at
 * cos 0.32–0.74 on every fragment over 512 tokens (0.999+ under 512). Setting
 * batchSize = contextSize restored agreement to 0.968–0.9995.
 */
export function localEmbedContextOptions(trainContextSize: number | undefined): { contextSize: number; batchSize: number } {
  const contextSize = trainContextSize && trainContextSize > 0
    ? Math.min(trainContextSize, LOCAL_EMBED_DEFAULT_CONTEXT * 4)
    : LOCAL_EMBED_DEFAULT_CONTEXT;
  return { contextSize, batchSize: contextSize };
}

/**
 * Generation result with optional logprobs
 */
export type GenerateResult = {
  text: string;
  model: string;
  logprobs?: TokenLogProb[];
  done: boolean;
};

/**
 * Rerank result for a single document
 */
export type RerankDocumentResult = {
  file: string;
  score: number;
  index: number;
};

/**
 * Batch rerank result
 */
export type RerankResult = {
  results: RerankDocumentResult[];
  model: string;
};

/**
 * Model info
 */
export type ModelInfo = {
  name: string;
  exists: boolean;
  path?: string;
};

/**
 * Options for embedding
 */
export type EmbedOptions = {
  model?: string;
  isQuery?: boolean;
  title?: string;
  /**
   * Abort signal for the remote embed fetch AND its 429-retry backoff (B4).
   * The query path passes AbortSignal.timeout(<remaining budget>) so a slow or
   * rate-limited embed cannot outlive the caller's deadline. Without it, the
   * hook's Promise.race only ABANDONS the embed promise — the underlying fetch
   * and retry sleeps keep running; the signal actually CANCELS them.
   */
  signal?: AbortSignal;
};

/**
 * Options for text generation
 */
export type GenerateOptions = {
  model?: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
};

/**
 * Judge-only chat request/result (v0.29.0). Consumed by generateJudgeChat — the
 * judge factory's openai lane. Deliberately NOT part of GenerateOptions: the
 * legacy generate() wire shape must stay byte-identical for existing consumers.
 */
export type JudgeChatRequest = {
  system: string;
  user: string;
  /** JSON schema for a response_format json_schema constraint; omitted → prompt-only. */
  schema?: Record<string, unknown>;
  maxTokens: number;
  temperature?: number;
};

export type JudgeChatResult =
  | { ok: true; text: string; model: string; truncated: boolean }
  | { ok: false; reason: "unavailable" | "http" | "timeout" | "aborted"; detail: string };

/**
 * Options for reranking
 */
export type RerankOptions = {
  model?: string;
};

/**
 * Supported query types for different search backends
 */
export type QueryType = 'lex' | 'vec' | 'hyde';

/**
 * A single query and its target backend type
 */
export type Queryable = {
  type: QueryType;
  text: string;
};

/**
 * Template-residue / leak patterns that indicate an expansion line is NOT a real
 * query. The qmd-query-expansion finetune, when prompted out of distribution,
 * echoed the old verbose prompt's format hints and leaked Qwen3 thinking tags;
 * these never belong in a search query. Kept as a defensive guard even though the
 * terse QMD-faithful prompt (expandQueryRemote, 2026-06-23) fixed generation.
 */
const EXPANSION_JUNK_PATTERNS: RegExp[] = [
  /<\/?think>/i,
  /keyword search terms \(/i,
  /semantic search queries \(/i,
  /hypothetical document passage that answers the query/i,
  // Zero-information hyde boilerplate the qmd finetune emits when it does not
  // recognise the query's jargon (verified live 2026-09-26, master-harness-b1q42.83:
  // "The topic of integrator lease guard covers combined rental guard. Proper
  // implementation follows established patterns and best practices."). The exact
  // closing clause carries no retrievable content; kept to that literal phrase so a
  // real passage that merely mentions "best practices" is never rejected.
  /proper implementation follows established patterns and best practices/i,
];

/** True if an expansion text is empty or matches a known template-residue pattern. */
export function isJunkExpansion(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return EXPANSION_JUNK_PATTERNS.some(re => re.test(t));
}

/**
 * Strip stray Qwen3 `/no_think` / `/think` control tokens the model sometimes
 * echoes mid-line (generateRemote appends ` /no_think`, and the finetune can copy
 * it into a hyde passage). Only matches the token when it stands alone (start/space
 * bounded) so real paths like `src/think.ts` are never touched. Unlike the `<think>`
 * tag (which signals reasoning leakage → whole line rejected), a stray control token
 * just gets cleaned out so the otherwise-good line survives.
 */
function stripControlTokens(text: string): string {
  return text.replace(/(?:^|\s)\/(?:no_)?think(?=\s|$)/gi, " ").replace(/\s+/g, " ").trim();
}

/**
 * Shared guard for query-expansion output. Drops empty / template-residue /
 * think-tag lines and de-duplicates by (type, text). Used by BOTH the llm.ts
 * parsers and the store.ts wrapper (defense-in-depth across every provider).
 * Does NOT inject a fallback — callers decide what to do with an empty result,
 * and does NOT require the original query terms to appear (that would reject
 * legitimate synonyms and keyword-only expansions, e.g. a future zegen lex leg).
 */
export function sanitizeExpandedQueries(items: Queryable[]): Queryable[] {
  const seen = new Set<string>();
  const out: Queryable[] = [];
  for (const q of items) {
    const text = stripControlTokens(q.text);
    if (isJunkExpansion(text)) continue;
    const key = `${q.type}:${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type: q.type, text });
  }
  return out;
}

/**
 * Typed fallback expansion set, used when generation fails or sanitization leaves
 * nothing usable. lex+vec reuse the original query; hyde gets a minimal stub so the
 * vector leg still has a hypothetical-document signal.
 */
export function expansionFallback(query: string, includeLexical: boolean = true): Queryable[] {
  const out: Queryable[] = [
    { type: 'vec', text: query },
    { type: 'hyde', text: `Information about ${query}` },
  ];
  if (includeLexical) out.unshift({ type: 'lex', text: query });
  return out;
}

/**
 * True if `items` is exactly the typed fallback set for `query` — i.e. what every
 * llm.expandQuery failure path returns. The store wrapper uses this to detect a
 * leaked generation failure so it can return an expansions-only form WITHOUT
 * caching it (a transient failure must not poison the cache). Compares against the
 * default (lexical-included) fallback, which is what the store always requests.
 */
export function isFallbackExpansion(items: Queryable[], query: string): boolean {
  const fb = expansionFallback(query);
  return items.length === fb.length
    && items.every((q, i) => q.type === fb[i]!.type && q.text === fb[i]!.text);
}

// =============================================================================
// Query-anchored relevance gate (master-harness-b1q42.83)
// =============================================================================

/**
 * English function words + question words that carry no retrieval signal. Tokens
 * shorter than 3 chars are already excluded by contentTokens, so only >=3-char
 * words need listing here.
 */
const ANCHOR_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "but", "nor", "yet", "not", "are", "was", "were", "been", "being",
  "does", "did", "done", "doing", "has", "have", "had", "having", "its", "this", "that",
  "these", "those", "there", "here", "then", "than", "with", "without", "within", "from",
  "into", "onto", "about", "above", "below", "over", "under", "after", "before", "while",
  "during", "between", "via", "per", "any", "all", "some", "such", "own", "same", "too",
  "very", "just", "also", "only", "more", "most", "other", "again", "can", "could",
  "should", "would", "will", "shall", "may", "might", "must", "you", "your", "our",
  "they", "them", "their", "his", "her", "she", "him", "who", "whom", "whose", "what",
  "when", "where", "which", "why", "how", "whether", "get", "gets", "got", "use", "used",
  "using", "way", "ways", "one", "each", "every", "out", "off",
]);

/**
 * Light suffix stemmer: one of ies→y / ing / ed (not "-eed") / s (not "-ss"), then a
 * trailing "e" (so the "-es" plural reduces via s-then-e: "worktrees" -> "worktree"
 * -> "worktre"), keeping a stem of at least 3 chars. Deliberately crude — it only
 * needs "lease"/"leases"/"leased", "cache"/"caching" and "retry"/"retries" to meet,
 * not linguistic accuracy.
 */
export function lightStem(token: string): string {
  let t = token;
  if (t.length > 4 && t.endsWith("ies")) t = t.slice(0, -3) + "y";
  else if (t.length > 5 && t.endsWith("ing")) t = t.slice(0, -3);
  else if (t.length > 4 && t.endsWith("ed") && !t.endsWith("eed")) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  if (t.length > 3 && t.endsWith("e")) t = t.slice(0, -1);
  return t;
}

/**
 * Stemmed content tokens of a text: lowercase alphanumeric runs of length >= 3,
 * minus ANCHOR_STOPWORDS, passed through lightStem. Returned as a set (a repeated
 * word counts once).
 */
export function contentTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || ANCHOR_STOPWORDS.has(raw)) continue;
    out.add(lightStem(raw));
  }
  return out;
}

/**
 * Query-anchored relevance gate for expansion legs. Unlike sanitizeExpandedQueries
 * (query-free by contract), this DOES look at the original query: a lex or vec leg
 * must share at least `need` stemmed content tokens with it, where
 * need = 1 when the query has <= 2 content tokens, else 2. hyde legs are exempt
 * (a hypothetical passage legitimately paraphrases). A query with no content tokens
 * disables the gate (nothing to anchor on).
 *
 * Why: the live qmd finetune, on jargon it does not know, emits same-shaped but
 * unrelated legs ("integrator lease guard" -> "combine rent watch", "multi lease
 * care") and stopword fragments ("how does the"). Those legs pull unrelated docs
 * into RRF fusion at 1x weight. Pure; returns the surviving items in input order.
 */
export function anchorExpansions(items: Queryable[], query: string): Queryable[] {
  const q = contentTokens(query);
  if (q.size === 0) return items.slice();
  const need = q.size <= 2 ? 1 : 2;
  return items.filter(item => {
    if (item.type === "hyde") return true;
    let shared = 0;
    for (const t of contentTokens(item.text)) if (q.has(t)) shared++;
    return shared >= need;
  });
}

/**
 * Document to rerank
 */
export type RerankDocument = {
  file: string;
  text: string;
  title?: string;
};

// =============================================================================
// Model Configuration
// =============================================================================

// HuggingFace model URIs for node-llama-cpp
// Format: hf:<user>/<repo>/<file>
export const DEFAULT_EMBED_MODEL = "hf:ggml-org/embeddinggemma-300M-GGUF/embeddinggemma-300M-Q8_0.gguf";

// =============================================================================
// Canonical embedding-model IDENTITY (master-harness-yidbh)
// =============================================================================
//
// RESOLUTION vs IDENTITY. `DEFAULT_EMBED_MODEL` above is a *resolution* handle: the hf:
// URI resolveModel() needs to fetch weights. It is NOT a model identity. Historically the
// same physical model was RECORDED in content_vectors.model under whichever string the
// producing arm happened to hold — the hf: URI from the in-process arm, the endpoint's
// echoed name from the remote arm, or (worse) the endpoint URL. One physical model, four
// names, all at the same dimension, therefore invisible to the dimension guard: that is
// the defect class that recurred three times (master-harness-92t7, ich.2, 54rlt).
//
// canonicalEmbedModelId() is the single normalization point. Every producer of an
// EmbeddingResult runs its model string through it, so exactly one identity per physical
// model reaches the store's write fence (assertWriteEmbedModelConsistent) and, for free,
// the read fence (assertQueryEmbedModelConsistent compares the endpoint-returned model,
// which now arrives canonical).
//
// The alias table below is the ONLY place the knowledge "these two strings name the same
// physical model" lives. There is deliberately NO fuzzy matching, NO suffix stripping, NO
// derivation: an unknown string passes through lowercased+trimmed and UNCHANGED, so two
// genuinely different models can never collapse into one. Adding an entry is an explicit,
// reviewable assertion of physical equivalence — never a guess.

/** Thrown when a value that can never be a model identity (e.g. an endpoint URL) is offered
 *  as one. Reaching this is a programming error, not user input: recording a URL would mint
 *  yet another identity for the same model. */
export class EmbedModelIdentityError extends Error {
  constructor(public readonly raw: string) {
    super(`Not a valid embedding-model identity: ${JSON.stringify(raw)} — a URL is an endpoint, not a model name`);
    this.name = "EmbedModelIdentityError";
  }
}

/**
 * Known variant spellings of ONE physical model → its kebab-canonical id (ADR-0077 / ADR-0074).
 *
 * Every entry must be justifiable by pointing at where the string comes from:
 *  - the hf: URI  — src/llm.ts DEFAULT_EMBED_MODEL, recorded by the in-process node-llama-cpp arm
 *  - "embeddinggemma" — echoed by the ollama endpoints when the request pins that name; the
 *    string BOTH live vaults already store (~/.cache/clawmem, ~/.cache-clawmem-nsfw)
 *  - "embeddinggemma:latest" — ollama's own canonical tag for the same 768-dim weights
 *    (`/api/tags` lists it; ollama echoes the requested string verbatim, so a caller pinning
 *    the tagged form writes a different identity for the identical model)
 *
 * NOT a rule: ":latest" is NOT stripped generically. For models where a pinned tag is a
 * genuinely different snapshot, tag-stripping would merge distinct geometries. Table only.
 */
const EMBED_MODEL_ALIASES: Record<string, string> = {
  "hf:ggml-org/embeddinggemma-300m-gguf/embeddinggemma-300m-q8_0.gguf": "embeddinggemma",
  "embeddinggemma": "embeddinggemma",
  "embeddinggemma:latest": "embeddinggemma",
};

/**
 * Normalize a raw embedding-model string to the identity that gets RECORDED in
 * content_vectors.model.
 *
 * - blank/null/undefined → "" (an unnamed identity; the store's write fence decides what to
 *   do with it — permitted only into a vault that holds no vectors yet)
 * - an http(s) URL → throws EmbedModelIdentityError (door closed by construction)
 * - a known alias → its canonical id
 * - anything else → lowercased + trimmed, otherwise UNCHANGED (never invented, never derived)
 */
export function canonicalEmbedModelId(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (/^https?:\/\//i.test(trimmed)) throw new EmbedModelIdentityError(raw);
  const lowered = trimmed.toLowerCase();
  return EMBED_MODEL_ALIASES[lowered] ?? lowered;
}
const DEFAULT_RERANK_MODEL = "hf:ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/qwen3-reranker-0.6b-q8_0.gguf";
const DEFAULT_GENERATE_MODEL = "hf:tobil/qmd-query-expansion-1.7B-gguf/qmd-query-expansion-1.7B-q4_k_m.gguf";

// Local model cache directory
const MODEL_CACHE_DIR = join(homedir(), ".cache", "qmd", "models");

// =============================================================================
// LLM Interface
// =============================================================================

/**
 * Abstract LLM interface - implement this for different backends
 */
export interface LLM {
  /**
   * Get embeddings for text
   */
  embed(text: string, options?: EmbedOptions): Promise<EmbeddingResult | null>;

  /**
   * Generate text completion
   */
  generate(prompt: string, options?: GenerateOptions): Promise<GenerateResult | null>;

  /**
   * Check if a model exists/is available
   */
  modelExists(model: string): Promise<ModelInfo>;

  /**
   * Expand a search query into multiple variations for different backends.
   * Returns a list of Queryable objects.
   */
  expandQuery(query: string, options?: { context?: string, includeLexical?: boolean, intent?: string }): Promise<Queryable[]>;

  /**
   * Rerank documents by relevance to a query
   * Returns list of documents with relevance scores (higher = more relevant)
   */
  rerank(query: string, documents: RerankDocument[], options?: RerankOptions): Promise<RerankResult>;

  /**
   * Dispose of resources
   */
  dispose(): Promise<void>;
}

// =============================================================================
// node-llama-cpp Implementation
// =============================================================================

export type LlamaCppConfig = {
  embedModel?: string;
  generateModel?: string;
  rerankModel?: string;
  modelCacheDir?: string;
  /**
   * Remote embedding server URL (e.g. "http://your-gpu-server:8088").
   * When set, embed() uses HTTP POST to /v1/embeddings instead of local node-llama-cpp.
   * Env: CLAWMEM_EMBED_URL
   */
  remoteEmbedUrl?: string;
  /**
   * API key for remote embedding service (e.g. OpenAI, Voyage AI, Jina AI, Cohere).
   * When set, sent as Authorization: Bearer header with embedding requests.
   * Env: CLAWMEM_EMBED_API_KEY
   */
  remoteEmbedApiKey?: string;
  /**
   * Model name to send with embedding requests (e.g. "text-embedding-3-small",
   * "voyage-4-large", "jina-embeddings-v3", "embed-v4.0").
   * Defaults to "embedding" (llama-server convention).
   * Env: CLAWMEM_EMBED_MODEL
   */
  remoteEmbedModel?: string;
  /**
   * Remote LLM server URL for text generation (e.g. http://localhost:8089).
   * When set, generate() calls /v1/chat/completions instead of local node-llama-cpp.
   */
  remoteLlmUrl?: string;
  /**
   * API key for the remote LLM service (independent of the embed/rerank keys —
   * the LLM endpoint may point at a different authenticated host than embedding).
   * When set, sent as Authorization: Bearer header with chat completion requests.
   * Env: CLAWMEM_LLM_API_KEY
   */
  remoteLlmApiKey?: string;
  /**
   * Remote LLM model name to send with chat completion requests.
   * Env: CLAWMEM_LLM_MODEL
   */
  remoteLlmModel?: string;
  /**
   * Optional top-level reasoning_effort field for Chat Completions endpoints that support it.
   * Example values: none, minimal, low, medium, high, xhigh.
   * Env: CLAWMEM_LLM_REASONING_EFFORT
   */
  remoteLlmReasoningEffort?: string;
  /**
   * Whether to append /no_think to remote LLM prompts.
   * Defaults to true to preserve current behavior with Qwen3-compatible endpoints.
   * Env: CLAWMEM_LLM_NO_THINK
   */
  remoteLlmNoThink?: boolean;
  /**
   * When true, generate() never falls back to in-process node-llama-cpp — a remote
   * failure quietly returns null instead. Set by the v0.29.0 judge factory so a
   * judge-scoped instance can never auto-download or run the stock local model.
   * Per-instance and quiet by design, distinct from the global
   * CLAWMEM_NO_LOCAL_MODELS download block.
   */
  noLocalFallback?: boolean;
  /**
   * Inactivity timeout in ms before unloading contexts (default: 2 minutes, 0 to disable).
   *
   * Per node-llama-cpp lifecycle guidance, we prefer keeping models loaded and only disposing
   * contexts when idle, since contexts (and their sequences) are the heavy per-session objects.
   * @see https://node-llama-cpp.withcat.ai/guide/objects-lifecycle
   */
  inactivityTimeoutMs?: number;
  /**
   * Whether to dispose models on inactivity (default: false).
   *
   * Keeping models loaded avoids repeated VRAM thrash; set to true only if you need aggressive
   * memory reclaim.
   */
  disposeModelsOnInactivity?: boolean;
  /**
   * Deadline (ms) for every outbound fetch() to a remote embed/LLM/rerank
   * server (default: 60_000, Env: CLAWMEM_REMOTE_FETCH_TIMEOUT_MS).
   *
   * Without this, a hung remote server rides Bun's own idle-timeout behavior,
   * which is neither fixed nor short — the 62xr.5 incident measured ~285s
   * per hung fragment (38 fragments x ~285s = ~3hr) because the fetch had no
   * explicit AbortSignal. AbortSignal.timeout(remoteFetchTimeoutMs) bounds
   * every embed/generate/rerank fetch deterministically; isTransportError()
   * classifies the resulting DOMException(name="TimeoutError") as a
   * transport failure so the circuit breaker trips on the first timeout.
   */
  remoteFetchTimeoutMs?: number;
};

/**
 * LLM implementation using node-llama-cpp
 */
// Default inactivity timeout: 2 minutes
const DEFAULT_INACTIVITY_TIMEOUT_MS = 2 * 60 * 1000;
// Default deadline for outbound fetches to remote embed/LLM servers (1d1fn/62xr.5).
const DEFAULT_REMOTE_FETCH_TIMEOUT_MS =
  parseInt(process.env.CLAWMEM_REMOTE_FETCH_TIMEOUT_MS || "60000", 10);
const ALLOWED_REMOTE_LLM_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);

function normalizeRemoteLlmReasoningEffort(value?: string): string | null {
  const raw = (value || "").trim().toLowerCase();
  if (!raw) return null;
  if (!ALLOWED_REMOTE_LLM_REASONING_EFFORTS.has(raw)) {
    console.warn(`[clawmem] Ignoring unsupported remoteLlmReasoningEffort=${raw}`);
    return null;
  }
  return raw;
}

function buildRemoteChatCompletionsUrl(remoteLlmUrl: string): string {
  const baseUrl = remoteLlmUrl.replace(/\/+$/, "");
  if (baseUrl.endsWith("/chat/completions")) return baseUrl;
  const endpoint = baseUrl.endsWith("/v1") ? "/chat/completions" : "/v1/chat/completions";
  return `${baseUrl}${endpoint}`;
}

// 5r0rd: per-embed-model token ceilings for truncateForEmbed's token-aware
// cap. lth's retro found the char-based cap (maxRemoteEmbedChars, calibrated
// for EmbeddingGemma's 2048-token context) structurally can't catch
// high-entropy content (UUIDs/paths/numeric scales) that sits UNDER the char
// cap but tokenizes past a DIFFERENT model's token ceiling — e.g.
// nomic-embed-text's 8192 vs EmbeddingGemma's 2048. Matched case-insensitively
// by substring against remoteEmbedModel, same convention as
// getCloudEmbedParams' URL matching. Unknown model → a conservative default
// (2048, EmbeddingGemma's ceiling — the smallest of the known models here).
// CLAWMEM_EMBED_MAX_TOKENS env override always wins when set to a positive int.
const EMBED_MODEL_TOKEN_CEILINGS: ReadonlyArray<{ match: string; ceiling: number }> = [
  { match: "nomic-embed-text", ceiling: 8192 },
  { match: "embeddinggemma", ceiling: 2048 },
  { match: "granite", ceiling: 512 },
];
const DEFAULT_EMBED_MODEL_TOKEN_CEILING = 2048;

export function resolveEmbedModelTokenCeiling(modelName: string | null | undefined): number {
  const envOverride = parseInt(process.env.CLAWMEM_EMBED_MAX_TOKENS || "", 10);
  if (Number.isFinite(envOverride) && envOverride > 0) return envOverride;
  const lower = (modelName || "").toLowerCase();
  for (const rule of EMBED_MODEL_TOKEN_CEILINGS) {
    if (lower.includes(rule.match)) return rule.ceiling;
  }
  return DEFAULT_EMBED_MODEL_TOKEN_CEILING;
}

/**
 * vn4rz.42 — advertised embed-context probe.
 *
 * Memoized per (endpoint, model) for the life of the process: `null` means
 * "asked and could not determine", which is cached just as firmly as a hit so
 * a non-ollama endpoint is probed once, not once per fragment. Exported reset
 * hook exists purely so tests can exercise more than one endpoint.
 */
const embedContextCache = new Map<string, Promise<number | null>>();

/** Test seam: drop the memoized /api/show results. */
export function resetEmbedContextCache(): void {
  embedContextCache.clear();
}

/** Conservative chars-per-token, env-overridable. */
export function resolveEmbedCharsPerToken(): number {
  const raw = parseFloat(process.env.CLAWMEM_EMBED_CHARS_PER_TOKEN || "");
  if (Number.isFinite(raw) && raw > 0) return raw;
  return EMBED_CHARS_PER_TOKEN;
}

/**
 * Pull `context_length` for `model` out of an ollama `POST /api/show` response.
 * The key is architecture-prefixed (e.g. `gemma3.context_length`,
 * `bert.context_length`), so match on the SUFFIX rather than guessing the
 * architecture. Returns null when the endpoint is not ollama, is unreachable,
 * or reports no context length — the caller then uses the named fallback.
 */
export function resolveEmbedContextProbeTimeoutMs(ceilingMs?: number): number {
  const raw = parseInt(process.env.CLAWMEM_EMBED_CONTEXT_PROBE_TIMEOUT_MS || "", 10);
  const base = Number.isFinite(raw) && raw > 0 ? raw : EMBED_CONTEXT_PROBE_TIMEOUT_MS;
  // The probe sits IN FRONT of the embed fetch, so it must never widen the
  // caller's deadline: a hung endpoint has to still fail at ~remoteFetchTimeoutMs
  // (the 1d1fn guarantee), not at that plus a probe timeout.
  return ceilingMs && ceilingMs > 0 ? Math.min(base, ceilingMs) : base;
}

export async function fetchAdvertisedEmbedContext(
  baseUrl: string,
  model: string,
  headers: Record<string, string> = {},
  timeoutMs: number = resolveEmbedContextProbeTimeoutMs()
): Promise<number | null> {
  try {
    const resp = await modelFetch(`${baseUrl.replace(/\/+$/, "")}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { model_info?: Record<string, unknown> };
    const info = data?.model_info;
    if (!info || typeof info !== "object") return null;
    for (const [key, value] of Object.entries(info)) {
      if (!key.endsWith(".context_length") && key !== "context_length") continue;
      const n = typeof value === "number" ? value : parseInt(String(value), 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  } catch {
    // A probe failure is NEVER an embed failure — it must not trip the remote
    // breaker and must not throw into the embed path.
    return null;
  }
}

/** Memoized wrapper around fetchAdvertisedEmbedContext. */
export function advertisedEmbedContext(
  baseUrl: string,
  model: string,
  headers: Record<string, string> = {},
  timeoutMs?: number
): Promise<number | null> {
  if (modelHeld(baseUrl)) return Promise.resolve(null); // not asked, so nothing to remember
  const key = `${baseUrl}\u0000${model}`;
  let pending = embedContextCache.get(key);
  if (!pending) {
    pending = fetchAdvertisedEmbedContext(baseUrl, model, headers, timeoutMs ?? resolveEmbedContextProbeTimeoutMs());
    embedContextCache.set(key, pending);
  }
  return pending;
}

export class LlamaCpp implements LLM {
  private llama: Llama | null = null;
  private embedModel: LlamaModel | null = null;
  private embedContext: LlamaEmbeddingContext | null = null;
  private generateModel: LlamaModel | null = null;
  private rerankModel: LlamaModel | null = null;
  private rerankContext: Awaited<ReturnType<LlamaModel["createRankingContext"]>> | null = null;

  private embedModelUri: string;
  /** The canonical identity RECORDED for vectors produced by the in-process arm.
   *  Resolved ONCE here (not per fragment) — embedLocalBatch is a hot path. */
  private readonly embedModelId: string;
  private generateModelUri: string;
  private rerankModelUri: string;
  private modelCacheDir: string;
  private remoteEmbedUrl: string | null;
  private remoteEmbedApiKey: string | null;
  private remoteEmbedModel: string;
  private remoteLlmUrl: string | null;
  private remoteLlmApiKey: string | null;
  private remoteLlmModel: string;
  private remoteLlmReasoningEffort: string | null;
  private remoteLlmNoThink: boolean;
  private noLocalFallback: boolean;

  // Ensure we don't load the same model concurrently (which can allocate duplicate VRAM).
  private embedModelLoadPromise: Promise<LlamaModel> | null = null;
  private generateModelLoadPromise: Promise<LlamaModel> | null = null;
  private rerankModelLoadPromise: Promise<LlamaModel> | null = null;

  // Inactivity timer for auto-unloading models
  private inactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private inactivityTimeoutMs: number;
  private disposeModelsOnInactivity: boolean;

  // Track disposal state to prevent double-dispose
  private disposed = false;

  // Cooldown-based down-cache for remote services.
  // Timestamps (ms since epoch) until which we skip remote and use local fallback.
  // Resets after cooldown expires — one network hiccup doesn't permanently disable GPU.
  private remoteEmbedDownUntil = 0;
  private remoteLlmDownUntil = 0;
  private remoteEmbedFallbackNotifiedUntil = 0;
  private remoteLlmFallbackNotifiedUntil = 0;
  private static readonly REMOTE_COOLDOWN_MS = 60_000; // 60s cooldown on transport failure

  // 1d1fn: explicit ceiling on remote embed/LLM/rerank fetches. Without this,
  // a hung server (GPU contention, dropped connection with no RST) rides
  // Bun's own idle-timeout behavior — which is neither fixed nor short
  // across environments/versions and was observed taking ~285s/fragment in
  // the 62xr.5 incident (38 fragments x ~285s = ~3hr). See
  // LlamaCppConfig.remoteFetchTimeoutMs for the full rationale.
  private remoteFetchTimeoutMs: number;

  constructor(config: LlamaCppConfig = {}) {
    this.embedModelUri = config.embedModel || DEFAULT_EMBED_MODEL;
    this.embedModelId = canonicalEmbedModelId(this.embedModelUri);
    this.generateModelUri = config.generateModel || DEFAULT_GENERATE_MODEL;
    this.rerankModelUri = config.rerankModel || DEFAULT_RERANK_MODEL;
    this.modelCacheDir = config.modelCacheDir || MODEL_CACHE_DIR;
    this.remoteEmbedUrl = config.remoteEmbedUrl || null;
    this.remoteEmbedApiKey = config.remoteEmbedApiKey || null;
    this.remoteEmbedModel = config.remoteEmbedModel || "embedding";
    this.remoteLlmUrl = config.remoteLlmUrl || null;
    this.remoteLlmApiKey = config.remoteLlmApiKey || null;
    const normalizedRemoteLlmModel = config.remoteLlmModel?.trim();
    this.remoteLlmModel = normalizedRemoteLlmModel || "qwen3";
    this.remoteLlmReasoningEffort = normalizeRemoteLlmReasoningEffort(config.remoteLlmReasoningEffort);
    this.remoteLlmNoThink = config.remoteLlmNoThink ?? true;
    this.noLocalFallback = config.noLocalFallback ?? false;
    this.inactivityTimeoutMs = config.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS;
    this.disposeModelsOnInactivity = config.disposeModelsOnInactivity ?? false;
    this.remoteFetchTimeoutMs = config.remoteFetchTimeoutMs ?? DEFAULT_REMOTE_FETCH_TIMEOUT_MS;
  }

  /**
   * Reset the inactivity timer. Called after each model operation.
   * When timer fires, models are unloaded to free memory.
   */
  private touchActivity(): void {
    // Clear existing timer
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }

    // Only set timer if we have disposable contexts and timeout is enabled
    if (this.inactivityTimeoutMs > 0 && this.hasLoadedContexts()) {
      this.inactivityTimer = setTimeout(() => {
        this.unloadIdleResources().catch(err => {
          console.error("Error unloading idle resources:", err);
        });
      }, this.inactivityTimeoutMs);
      // Don't keep process alive just for this timer
      this.inactivityTimer.unref();
    }
  }

  /**
   * Check if any contexts are currently loaded (and therefore worth unloading on inactivity).
   */
  private hasLoadedContexts(): boolean {
    return !!this.embedContext || !!this.rerankContext;
  }

  /**
   * Unload idle resources but keep the instance alive for future use.
   *
   * By default, this disposes contexts (and their dependent sequences), while keeping models loaded.
   * This matches the intended lifecycle: model → context → sequence, where contexts are per-session.
   */
  async unloadIdleResources(): Promise<void> {
    // Don't unload if already disposed
    if (this.disposed) {
      return;
    }

    // Clear timer
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }

    // Dispose contexts first
    if (this.embedContext) {
      await this.embedContext.dispose();
      this.embedContext = null;
    }
    if (this.rerankContext) {
      await this.rerankContext.dispose();
      this.rerankContext = null;
    }

    // Optionally dispose models too (opt-in)
    if (this.disposeModelsOnInactivity) {
      if (this.embedModel) {
        await this.embedModel.dispose();
        this.embedModel = null;
      }
      if (this.generateModel) {
        await this.generateModel.dispose();
        this.generateModel = null;
      }
      if (this.rerankModel) {
        await this.rerankModel.dispose();
        this.rerankModel = null;
      }
      // Reset load promises so models can be reloaded later
      this.embedModelLoadPromise = null;
      this.generateModelLoadPromise = null;
      this.rerankModelLoadPromise = null;
    }

    // Note: We keep llama instance alive - it's lightweight
  }

  /**
   * Ensure model cache directory exists
   */
  private ensureModelCacheDir(): void {
    if (!existsSync(this.modelCacheDir)) {
      mkdirSync(this.modelCacheDir, { recursive: true });
    }
  }

  /**
   * Initialize the llama instance (lazy)
   */
  private async ensureLlama(): Promise<Llama> {
    if (!this.llama) {
      const { getLlama, LlamaLogLevel } = await getNodeLlamaCpp();
      this.llama = await getLlama({ logLevel: LlamaLogLevel.error });
    }
    return this.llama;
  }

  /**
   * Resolve a model URI to a local path, downloading if needed.
   * Set CLAWMEM_NO_LOCAL_MODELS=true to prevent auto-downloads (GPU-only mode).
   */
  private async resolveModel(modelUri: string): Promise<string> {
    if (process.env.CLAWMEM_NO_LOCAL_MODELS === "true") {
      throw new Error(`Local model download blocked (CLAWMEM_NO_LOCAL_MODELS=true). Model: ${modelUri}. Set CLAWMEM_EMBED_URL / CLAWMEM_LLM_URL / CLAWMEM_RERANK_URL to use GPU endpoints.`);
    }
    this.ensureModelCacheDir();
    const { resolveModelFile } = await getNodeLlamaCpp();
    return await resolveModelFile(modelUri, this.modelCacheDir);
  }

  /**
   * Load embedding model (lazy) — used for in-process CPU fallback when no remote embed server.
   * Auto-downloads EmbeddingGemma-300M from HuggingFace on first use (~300MB).
   */
  private async ensureEmbedModel(): Promise<LlamaModel> {
    if (this.embedModel) {
      return this.embedModel;
    }
    if (this.embedModelLoadPromise) {
      return await this.embedModelLoadPromise;
    }

    this.embedModelLoadPromise = (async () => {
      const llama = await this.ensureLlama();
      const modelPath = await this.resolveModel(this.embedModelUri);
      const model = await llama.loadModel({ modelPath });
      this.embedModel = model;
      this.touchActivity();
      return model;
    })();

    try {
      return await this.embedModelLoadPromise;
    } finally {
      this.embedModelLoadPromise = null;
    }
  }

  /**
   * Get or create a single embedding context (lazy).
   */
  private async ensureEmbedContext(): Promise<LlamaEmbeddingContext> {
    if (this.embedContext) {
      this.touchActivity();
      return this.embedContext;
    }
    const model = await this.ensureEmbedModel();
    this.embedContext = await model.createEmbeddingContext(localEmbedContextOptions(model.trainContextSize));
    this.touchActivity();
    return this.embedContext;
  }

  /**
   * Load generation model (lazy) - context is created fresh per call
   */
  private async ensureGenerateModel(): Promise<LlamaModel> {
    if (!this.generateModel) {
      if (this.generateModelLoadPromise) {
        return await this.generateModelLoadPromise;
      }

      this.generateModelLoadPromise = (async () => {
        const llama = await this.ensureLlama();
        const modelPath = await this.resolveModel(this.generateModelUri);
        const model = await llama.loadModel({ modelPath });
        this.generateModel = model;
        return model;
      })();

      try {
        await this.generateModelLoadPromise;
      } finally {
        this.generateModelLoadPromise = null;
      }
    }
    this.touchActivity();
    if (!this.generateModel) {
      throw new Error("Generate model not loaded");
    }
    return this.generateModel;
  }

  /**
   * Load rerank model (lazy)
   */
  private async ensureRerankModel(): Promise<LlamaModel> {
    if (this.rerankModel) {
      return this.rerankModel;
    }
    if (this.rerankModelLoadPromise) {
      return await this.rerankModelLoadPromise;
    }

    this.rerankModelLoadPromise = (async () => {
      const llama = await this.ensureLlama();
      const modelPath = await this.resolveModel(this.rerankModelUri);
      const model = await llama.loadModel({ modelPath });
      this.rerankModel = model;
      return model;
    })();

    try {
      return await this.rerankModelLoadPromise;
    } finally {
      this.rerankModelLoadPromise = null;
    }
  }

  /**
   * Load rerank context (lazy). Context can be disposed and recreated without reloading the model.
   */
  private async ensureRerankContext(): Promise<Awaited<ReturnType<LlamaModel["createRankingContext"]>>> {
    if (!this.rerankContext) {
      const model = await this.ensureRerankModel();
      this.rerankContext = await model.createRankingContext();
    }
    this.touchActivity();
    return this.rerankContext;
  }

  // ==========================================================================
  // Tokenization
  // ==========================================================================

  /**
   * Tokenize text using the generate model's tokenizer
   * Returns tokenizer tokens (opaque type from node-llama-cpp)
   */
  async tokenize(text: string): Promise<readonly LlamaToken[]> {
    const model = await this.ensureGenerateModel();
    return model.tokenize(text);
  }

  /**
   * Count tokens in text using the generate model's tokenizer
   */
  async countTokens(text: string): Promise<number> {
    const tokens = await this.tokenize(text);
    return tokens.length;
  }

  /**
   * Detokenize token IDs back to text
   */
  async detokenize(tokens: readonly LlamaToken[]): Promise<string> {
    const model = await this.ensureGenerateModel();
    return model.detokenize(tokens);
  }

  // ==========================================================================
  // Core API methods
  // ==========================================================================

  async embed(text: string, options: EmbedOptions = {}): Promise<EmbeddingResult | null> {
    // Remote server or cloud API — preferred path
    if (this.remoteEmbedUrl && !this.isRemoteEmbedDown()) {
      const extraParams = this.getCloudEmbedParams(!!options.isQuery);
      const result = await this.embedRemote(text, extraParams, undefined, options.signal);
      if (result) return result;
      // Cloud providers don't fall back — if API key is set, the user chose cloud
      if (this.isCloudEmbedding()) return null;
      // HTTP/API errors mean the endpoint is reachable; only transport
      // failures set cooldown and fall through to local fallback.
      if (!this.isRemoteEmbedDown()) return null;
      // Transport failure already set cooldown in embedRemote — fall through
    }

    // Remote is in cooldown or was never configured — try local fallback
    if (this.remoteEmbedUrl && this.isRemoteEmbedDown()) {
      if (process.env.CLAWMEM_NO_LOCAL_MODELS === "true") return null;
      // Medium-fix (B4): a deadline-bounded caller (query path, signal set)
      // cannot afford a local model load/download during a remote cooldown —
      // embedLocal ignores the abort signal and can run for seconds/minutes.
      // Skip the local fallback and let the caller degrade (searchVec → [] →
      // FTS). Pure-local mode (no remoteEmbedUrl) never enters this branch, so
      // local-only deployments still embed.
      if (options.signal) return null;
      this.noteRemoteFallback(
        "embed",
        this.isLoopbackUrl(this.remoteEmbedUrl)
          ? "[embed] Local embedding endpoint unavailable; using in-process fallback during cooldown"
          : "[embed] Remote embed in cooldown, using in-process fallback"
      );
    }

    // In-process fallback via node-llama-cpp (auto-downloads EmbeddingGemma on first use)
    return this.embedLocal(text);
  }

  /**
   * Batch embed multiple texts efficiently.
   * Remote: single HTTP request with up to 50 texts.
   * Local: sequential via node-llama-cpp embedding context.
   */
  async embedBatch(texts: string[]): Promise<(EmbeddingResult | null)[]> {
    if (texts.length === 0) return [];

    // Remote server or cloud API
    if (this.remoteEmbedUrl && !this.isRemoteEmbedDown()) {
      const extraParams = this.getCloudEmbedParams(false);
      const results = await this.embedRemoteBatch(texts, extraParams);
      // If we got at least one result, remote is working
      if (results.some(r => r !== null)) return results;
      // Cloud providers don't fall back
      if (this.isCloudEmbedding()) return results;
      // HTTP/API errors mean the endpoint is reachable; only transport
      // failures set cooldown and fall through to local fallback.
      if (!this.isRemoteEmbedDown()) return results;
      // Transport failure already set cooldown in embedRemoteBatch — fall through
    }

    // Remote is in cooldown or was never configured — try local fallback
    if (this.remoteEmbedUrl && this.isRemoteEmbedDown()) {
      if (process.env.CLAWMEM_NO_LOCAL_MODELS === "true") return texts.map(() => null);
      this.noteRemoteFallback(
        "embed",
        this.isLoopbackUrl(this.remoteEmbedUrl)
          ? "[embed] Local embedding endpoint unavailable; using in-process fallback during cooldown"
          : "[embed] Remote embed in cooldown, using in-process fallback"
      );
    }

    // In-process fallback via node-llama-cpp
    return this.embedLocalBatch(texts);
  }

  /** In-process embedding via node-llama-cpp with truncation guard */
  private async embedLocal(text: string): Promise<EmbeddingResult | null> {
    try {
      const context = await this.ensureEmbedContext();
      const safeText = this.truncateForLocalEmbed(text);
      const embedding = await context.getEmbeddingFor(safeText);
      return {
        embedding: Array.from(embedding.vector),
        model: this.embedModelId,
        endpoint: LOCAL_EMBED_ARM_LABEL,
        input: safeText,
      };
    } catch (error) {
      console.error("[embed] Local embedding error:", error);
      return null;
    }
  }

  /** In-process batch embedding via node-llama-cpp with truncation guard */
  private async embedLocalBatch(texts: string[]): Promise<(EmbeddingResult | null)[]> {
    try {
      const context = await this.ensureEmbedContext();
      const results: (EmbeddingResult | null)[] = [];
      for (const text of texts) {
        try {
          const safeText = this.truncateForLocalEmbed(text);
          const embedding = await context.getEmbeddingFor(safeText);
          results.push({ embedding: Array.from(embedding.vector), model: this.embedModelId, endpoint: LOCAL_EMBED_ARM_LABEL, input: safeText });
        } catch (err) {
          console.error("[embed] Local batch embedding error:", err);
          results.push(null);
        }
      }
      return results;
    } catch (error) {
      console.error("[embed] Failed to initialize local embedding:", error);
      return texts.map(() => null);
    }
  }

  /** Truncate text to maxRemoteEmbedChars for local in-process embedding (prevents context overflow crash) */
  private truncateForLocalEmbed(text: string): string {
    if (text.length <= this.maxRemoteEmbedChars) return text;
    return text.slice(0, this.maxRemoteEmbedChars);
  }

  // ---------- Remote failure classification ----------

  /**
   * Classify whether an error is a transport failure (server unreachable)
   * vs an HTTP error (server received request but rejected it) or abort.
   * Only transport failures should trigger the down-cache cooldown.
   */
  private isTransportError(error: unknown): boolean {
    // 62xr.5: AbortSignal.timeout() fires a DOMException named "TimeoutError"
    // (not "AbortError" — that name is reserved for caller-initiated abort,
    // see isAbortError below). A hung remote server tripping our own
    // deadline IS a transport failure — treat it exactly like ECONNREFUSED
    // so the circuit breaker trips instead of every fragment eating the
    // full timeout one at a time.
    if (error instanceof DOMException && error.name === "TimeoutError") return true;
    if ((error as any)?.name === "TimeoutError") return true;
    if (error instanceof TypeError && String(error.message).includes("fetch")) return true; // fetch network error
    const code = (error as any)?.code || (error as any)?.cause?.code;
    if (code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "ENOTFOUND" ||
        code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ECONNRESET" ||
        code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" ||
        code === "UND_ERR_BODY_TIMEOUT") return true;
    const msg = String((error as any)?.message || "").toLowerCase();
    if (msg.includes("econnrefused") || msg.includes("etimedout") || msg.includes("enotfound") ||
        msg.includes("ehostunreach") || msg.includes("enetunreach") ||
        msg.includes("unable to connect") || msg.includes("connectionrefused") ||
        msg.includes("connection refused") ||
        msg.includes("the operation timed out") ||
        msg.includes("socket connection was closed unexpectedly")) return true;
    return false;
  }

  private isAbortError(error: unknown): boolean {
    return (error instanceof DOMException && error.name === "AbortError") ||
           (error as any)?.name === "AbortError";
  }

  private isRemoteLlmDown(): boolean {
    return Date.now() < this.remoteLlmDownUntil;
  }

  private isRemoteEmbedDown(): boolean {
    return Date.now() < this.remoteEmbedDownUntil;
  }

  private isLoopbackUrl(url: string | null | undefined): boolean {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
    } catch {
      const lower = url.toLowerCase();
      return lower.includes("localhost") || lower.includes("127.0.0.1") || lower.includes("[::1]");
    }
  }

  private noteRemoteFallback(kind: "embed" | "llm", message: string): void {
    const now = Date.now();
    if (kind === "embed") {
      if (now < this.remoteEmbedFallbackNotifiedUntil) return;
      this.remoteEmbedFallbackNotifiedUntil = this.remoteEmbedDownUntil || (now + LlamaCpp.REMOTE_COOLDOWN_MS);
      if (this.isLoopbackUrl(this.remoteEmbedUrl)) console.warn(message);
      else console.error(message);
      return;
    }

    if (now < this.remoteLlmFallbackNotifiedUntil) return;
    this.remoteLlmFallbackNotifiedUntil = this.remoteLlmDownUntil || (now + LlamaCpp.REMOTE_COOLDOWN_MS);
    if (this.isLoopbackUrl(this.remoteLlmUrl)) console.warn(message);
    else console.error(message);
  }

  private markRemoteLlmDown(): void {
    this.remoteLlmDownUntil = Date.now() + LlamaCpp.REMOTE_COOLDOWN_MS;
    this.remoteLlmFallbackNotifiedUntil = 0;
    this.noteRemoteFallback(
      "llm",
      this.isLoopbackUrl(this.remoteLlmUrl)
        ? "[generate] Local LLM endpoint unavailable, cooldown 60s before retry"
        : "[generate] Remote LLM unreachable, cooldown 60s before retry"
    );
  }

  private markRemoteEmbedDown(): void {
    this.remoteEmbedDownUntil = Date.now() + LlamaCpp.REMOTE_COOLDOWN_MS;
    this.remoteEmbedFallbackNotifiedUntil = 0;
    this.noteRemoteFallback(
      "embed",
      this.isLoopbackUrl(this.remoteEmbedUrl)
        ? "[embed] Local embedding endpoint unavailable, cooldown 60s before retry"
        : "[embed] Remote embed server unreachable, cooldown 60s before retry"
    );
  }

  // ---------- Remote embedding (GPU server or cloud API via /v1/embeddings) ----------

  // Default: 6000 chars for EmbeddingGemma-300M (2048-token context).
  // At ~3 chars/token (mixed code+prose), 6000 chars ≈ 2000 tokens — safely under 2048.
  // Pure code tokenizes at ~2 chars/token (3000 tokens) but chunks are pre-split
  // at 900 tokens so this only applies to the formatting wrapper.
  // Override via CLAWMEM_EMBED_MAX_CHARS (e.g. 1100 for granite-278m, 512-token context).
  // Cloud providers (API key set) skip truncation entirely.
  /**
   * Explicit operator override (CLAWMEM_EMBED_MAX_CHARS). When set it wins over
   * everything, including the endpoint's advertised context — an operator who
   * pins a number means it. `null` = not set, derive instead (vn4rz.42).
   */
  private readonly embedMaxCharsOverride: number | null = (() => {
    const raw = parseInt(process.env.CLAWMEM_EMBED_MAX_CHARS || "", 10);
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  })();

  /**
   * Synchronous character cap. Used directly by the in-process (local) embed
   * arm, and as the pre-probe floor on the remote arm. Derived from the named
   * fallback context rather than a hardcoded guess (vn4rz.42 replaced the old
   * literal 6000); the remote path refines this from the endpoint's ADVERTISED
   * context_length in resolveEmbedCharBudget().
   */
  private readonly maxRemoteEmbedChars: number =
    this.embedMaxCharsOverride ?? Math.floor(FALLBACK_EMBED_CONTEXT_TOKENS * resolveEmbedCharsPerToken());

  private isCloudEmbedding(): boolean {
    return !!this.remoteEmbedApiKey;
  }

  /** Detect cloud provider from embed URL and return provider-specific request params */
  private getCloudEmbedParams(isQuery: boolean): Record<string, unknown> {
    if (!this.isCloudEmbedding() || !this.remoteEmbedUrl) return {};
    const url = this.remoteEmbedUrl.toLowerCase();
    if (url.includes("jina.ai")) {
      return { task: isQuery ? "retrieval.query" : "retrieval.passage", truncate: true };
    }
    if (url.includes("voyageai.com")) {
      return { input_type: isQuery ? "query" : "document" };
    }
    if (url.includes("cohere.")) {
      return { input_type: isQuery ? "search_query" : "search_document", truncate: "END" };
    }
    if (url.includes("openai.com")) {
      const dims = parseInt(process.env.CLAWMEM_EMBED_DIMENSIONS || "", 10);
      return dims > 0 ? { dimensions: dims } : {};
    }
    return {};
  }

  /**
   * Build the AbortSignal for a remote fetch: always enforces
   * this.remoteFetchTimeoutMs as a deadline, and additionally honors a
   * caller-supplied signal (cancellation) if one was passed in. Use this
   * for every outbound fetch() to a remote embed/LLM server (62xr.5).
   */
  private remoteFetchSignal(callerSignal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.remoteFetchTimeoutMs);
    return callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
  }

  private getEmbedHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.remoteEmbedApiKey) {
      headers["Authorization"] = `Bearer ${this.remoteEmbedApiKey}`;
    }
    return headers;
  }

  private getLlmHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.remoteLlmApiKey) {
      headers["Authorization"] = `Bearer ${this.remoteLlmApiKey}`;
    }
    return headers;
  }

  /**
   * Token-aware cap seam (5r0rd): tokenize `text`, and if it exceeds
   * `maxTokens`, slice to the first `maxTokens` tokens and detokenize back to
   * a string (a truncate, not a chunker — only the FIRST ceiling-worth of
   * tokens is kept). Defaults to the local generate-model tokenizer
   * (this.tokenize/this.detokenize), which requires a real GGUF model on
   * disk (or throws immediately when CLAWMEM_NO_LOCAL_MODELS=true — see
   * resolveModel). Protected so a test subclass can override this ENTIRE
   * method to stub tokenizer behavior without loading a real model — the
   * required testability seam for exercising the token-aware path in unit
   * tests.
   */
  protected async truncateToTokenCeiling(text: string, maxTokens: number): Promise<string> {
    const tokens = await this.tokenize(text);
    if (tokens.length <= maxTokens) return text;
    return await this.detokenize(tokens.slice(0, maxTokens));
  }

  /**
   * Token ceiling for the configured remote embed model, preferring what the
   * ENDPOINT advertises over any local table (vn4rz.42). Order:
   *   1. CLAWMEM_EMBED_MAX_TOKENS  — explicit operator override
   *   2. the endpoint's advertised `*.context_length` (memoized /api/show)
   *   3. the per-model table / named fallback (resolveEmbedModelTokenCeiling)
   */
  private async resolveEmbedTokenCeiling(): Promise<number> {
    const envOverride = parseInt(process.env.CLAWMEM_EMBED_MAX_TOKENS || "", 10);
    if (Number.isFinite(envOverride) && envOverride > 0) return envOverride;
    if (this.remoteEmbedUrl) {
      const advertised = await advertisedEmbedContext(
        this.remoteEmbedUrl,
        this.remoteEmbedModel,
        this.getEmbedHeaders(),
        resolveEmbedContextProbeTimeoutMs(this.remoteFetchTimeoutMs)
      );
      if (advertised !== null) return advertised;
    }
    return resolveEmbedModelTokenCeiling(this.remoteEmbedModel);
  }

  /**
   * Character budget for one outbound embed input, derived from the token
   * ceiling above via a deliberately conservative chars-per-token ratio.
   * An explicit CLAWMEM_EMBED_MAX_CHARS always wins.
   */
  private async resolveEmbedCharBudget(): Promise<{ chars: number; tokens: number }> {
    const tokens = await this.resolveEmbedTokenCeiling();
    if (this.embedMaxCharsOverride !== null) {
      return { chars: this.embedMaxCharsOverride, tokens };
    }
    return { chars: Math.max(1, Math.floor(tokens * resolveEmbedCharsPerToken())), tokens };
  }

  private async truncateForEmbed(text: string): Promise<string> {
    // Cloud providers handle their own context window limits
    if (this.isCloudEmbedding()) return text;

    // vn4rz.42: bound the input BEFORE the fetch, against a budget derived from
    // the model's advertised context. An oversized body must cost ~0s here
    // rather than stalling the endpoint until the 60s deadline fires and trips
    // the remote-embed breaker for every fragment behind it.
    const { chars: charBudget, tokens: tokenCeiling } = await this.resolveEmbedCharBudget();

    const charCapped = text.length > charBudget ? text.slice(0, charBudget) : text;
    if (charCapped.length < text.length) {
      // D4: a silent truncation is its own invisible-defect class. One line per
      // truncated input, on the operator-visible stream.
      console.error(
        `[embed] truncated oversized input: ${text.length} -> ${charCapped.length} chars ` +
        `(model=${this.remoteEmbedModel}, context=${tokenCeiling} tokens, ` +
        `${resolveEmbedCharsPerToken()} chars/token)`
      );
    }

    // Cheap short-circuit: a tokenizer can never produce more tokens than
    // input characters (every token spans >= 1 character), so if the
    // char-capped text is already at or under the token ceiling by CHAR
    // count, it's provably at or under the ceiling by TOKEN count too — skip
    // invoking the tokenizer entirely. This matters beyond perf: the default
    // tokenizer seam (this.tokenize -> ensureGenerateModel) loads/downloads a
    // real local GGUF model on first use, so touching it unconditionally for
    // every embed call (most of which are nowhere near either limit) is both
    // wasteful and a surprising side effect on the remote-embed-only path.
    if (charCapped.length <= tokenCeiling) return charCapped;

    try {
      // Authoritative when available: high-entropy content (UUIDs/paths/
      // numeric scales) can sit UNDER the char cap yet tokenize past the
      // model's actual token ceiling (lth) — char truncation alone can never
      // catch that; a token-aware cap is the only fix for that failure mode.
      return await this.truncateToTokenCeiling(charCapped, tokenCeiling);
    } catch (error) {
      // Tokenizer unavailable or threw (e.g. CLAWMEM_NO_LOCAL_MODELS=true, no
      // local model on disk) — never let a tokenizer failure break the embed
      // path. The char cap above is already the safety net in that case.
      return charCapped;
    }
  }

  /** Parse Retry-After header (seconds or HTTP-date) into milliseconds to wait */
  private parseRetryAfter(resp: Response): number | null {
    const header = resp.headers.get("retry-after");
    if (!header) return null;
    const secs = parseInt(header, 10);
    if (!isNaN(secs)) return secs * 1000;
    const date = Date.parse(header);
    if (!isNaN(date)) return Math.max(0, date - Date.now());
    return null;
  }

  /** Add ±25% jitter to a delay to prevent synchronized retries */
  private jitter(delayMs: number): number {
    return Math.floor(delayMs * (0.75 + Math.random() * 0.5));
  }

  /**
   * Sleep for `ms`, resolving early if `signal` aborts. Returns true if the
   * wait was cut short by an abort (caller should stop retrying), false if it
   * slept the full duration. Without this, a 429 backoff (up to 30s) would run
   * to completion even after the caller's deadline elapsed (B4).
   */
  private async abortableDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return true;
    if (!signal) {
      await new Promise(r => setTimeout(r, ms));
      return false;
    }
    return await new Promise<boolean>((resolve) => {
      const onAbort = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(false);
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async embedRemote(text: string, extraParams: Record<string, unknown> = {}, retries = 5, signal?: AbortSignal): Promise<EmbeddingResult | null> {
    if (this.isRemoteEmbedDown()) return null;
    const input = await this.truncateForEmbed(text);
    for (let attempt = 0; attempt < retries; attempt++) {
      if (signal?.aborted) return null; // caller deadline already elapsed — do not start another attempt
      try {
        const body: Record<string, unknown> = { input, model: this.remoteEmbedModel, ...extraParams };
        const resp = await modelFetch(`${this.remoteEmbedUrl}/v1/embeddings`, {
          method: "POST",
          headers: this.getEmbedHeaders(),
          body: JSON.stringify(body),
          // 1d1fn/62xr.5 bound + upstream v0.17 caller cancellation: always deadline the
          // fetch, and additionally honor the caller's signal when one is passed.
          signal: this.remoteFetchSignal(signal),
        });
        if (resp.status === 429) {
          const retryAfter = this.parseRetryAfter(resp);
          const delay = retryAfter ?? Math.min(1000 * 2 ** attempt, 30000);
          const jittered = this.jitter(delay);
          console.error(`Remote embed rate-limited, retry ${attempt + 1}/${retries} in ${jittered}ms`);
          if (await this.abortableDelay(jittered, signal)) return null; // deadline elapsed during backoff
          continue;
        }
        if (!resp.ok) {
          console.error(`Remote embed HTTP ${resp.status}: ${await resp.text()}`);
          return null;
        }
        const data = await resp.json() as {
          data: { embedding: number[] }[];
          model?: string;
        };
        return {
          embedding: data.data[0]!.embedding,
          // NEVER fall back to the URL — an endpoint is not a model identity.
          model: canonicalEmbedModelId(data.model || this.remoteEmbedModel),
          endpoint: this.remoteEmbedUrl ?? undefined,
          input,
        };
      } catch (error) {
        // An abort/timeout is an intentional caller-driven cancellation (the
        // query-path deadline), NOT a transport failure — do not trip the 60s
        // remote-down cooldown, which would needlessly force local fallback.
        const name = (error as { name?: string })?.name;
        if (signal?.aborted || name === "AbortError" || name === "TimeoutError") {
          return null;
        }
        if (this.isTransportError(error)) {
          this.markRemoteEmbedDown();
        } else {
          console.error("[embed] Remote embed error:", error);
        }
        return null;
      }
    }
    console.error("[embed] Remote embed: max retries exceeded (rate limit)");
    return null;
  }

  /**
   * Can the configured endpoint embed anything right now (master-harness-vn4rz.165)? Asks it
   * directly: the 60 s cooldown answers for the server without asking it, and the in-process
   * fallback answers in its place. An answer ends the cooldown. It asks again after each of
   * CLAWMEM_EMBED_PROBE_WAITS_MS (default 5, 10 and 20 s): a server that one bad text has
   * brought down is usually back by then, and only then can that text be told from an outage.
   */
  async remoteEmbedAnswers(): Promise<boolean> {
    if (!this.remoteEmbedUrl) return true; // in-process only: there is no endpoint to lose
    if (modelHeld(this.remoteEmbedUrl)) return false; // held: waiting brings nothing (6ih60.14)
    const waits = (process.env.CLAWMEM_EMBED_PROBE_WAITS_MS ?? "5000,10000,20000").split(",").map(Number).filter(ms => ms > 0);
    for (const ms of [0, ...waits]) {
      if (ms) await new Promise(r => setTimeout(r, ms));
      this.remoteEmbedDownUntil = 0;
      if (await this.embedRemote("clawmem endpoint probe", this.getCloudEmbedParams(false), 1)) return true;
    }
    return false;
  }

  /** Token usage from the last successful batch embed call (for adaptive pacing) */
  lastBatchTokens = 0;

  private async embedRemoteBatch(texts: string[], extraParams: Record<string, unknown> = {}, retries = 3): Promise<(EmbeddingResult | null)[]> {
    if (this.isRemoteEmbedDown()) return texts.map(() => null);
    const truncated = await Promise.all(texts.map(t => this.truncateForEmbed(t)));
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const body: Record<string, unknown> = { input: truncated, model: this.remoteEmbedModel, ...extraParams };
        const resp = await modelFetch(`${this.remoteEmbedUrl}/v1/embeddings`, {
          method: "POST",
          headers: this.getEmbedHeaders(),
          body: JSON.stringify(body),
          signal: this.remoteFetchSignal(),
        });
        if (resp.status === 429) {
          const retryAfter = this.parseRetryAfter(resp);
          const delay = retryAfter ?? Math.min(5000 * 2 ** attempt, 60000);
          const jittered = this.jitter(delay);
          console.error(`Remote batch embed rate-limited, retry ${attempt + 1}/${retries} in ${(jittered / 1000).toFixed(1)}s${retryAfter ? ` (Retry-After: ${Math.ceil(retryAfter / 1000)}s)` : ""}`);
          await new Promise(r => setTimeout(r, jittered));
          continue;
        }
        if (!resp.ok) {
          console.error(`Remote batch embed HTTP ${resp.status}: ${await resp.text()}`);
          return texts.map(() => null);
        }
        const data = await resp.json() as {
          data: { embedding: number[]; index: number }[];
          model?: string;
          usage?: { total_tokens?: number; prompt_tokens?: number };
        };
        this.lastBatchTokens = data.usage?.total_tokens ?? data.usage?.prompt_tokens ?? 0;
        // NEVER fall back to the URL — an endpoint is not a model identity.
        const modelName = canonicalEmbedModelId(data.model || this.remoteEmbedModel);
        const results: (EmbeddingResult | null)[] = new Array(texts.length).fill(null);
        for (const item of data.data) {
          results[item.index] = { embedding: item.embedding, model: modelName, endpoint: this.remoteEmbedUrl ?? undefined, input: truncated[item.index] };
        }
        return results;
      } catch (error) {
        if (this.isTransportError(error)) {
          this.markRemoteEmbedDown();
        } else {
          console.error("[embed] Remote batch embed error:", error);
        }
        return texts.map(() => null);
      }
    }
    console.error("[embed] Remote batch embed: max retries exceeded (rate limit)");
    return texts.map(() => null);
  }

  async generate(prompt: string, options: GenerateOptions = {}): Promise<GenerateResult | null> {
    const maxTokens = options.maxTokens ?? 150;
    const temperature = options.temperature ?? 0;

    // Remote LLM server (GPU) — preferred path
    if (this.remoteLlmUrl && !this.isRemoteLlmDown()) {
      const result = await this.generateRemote(prompt, maxTokens, temperature, options.signal);
      if (result) return result;
      // If remote failed but NOT transport error (HTTP 400/500, abort), don't fall through
      if (!this.isRemoteLlmDown()) return null;
      // Transport failure set cooldown — fall through to local
    }

    // Judge-scoped instances never run local inference (v0.29.0) — quiet null,
    // typed diagnostics live at the judge layer.
    if (this.noLocalFallback) return null;

    // Remote is in cooldown or was never configured — try local fallback
    if (this.remoteLlmUrl && this.isRemoteLlmDown()) {
      if (process.env.CLAWMEM_NO_LOCAL_MODELS === "true") return null;
      this.noteRemoteFallback(
        "llm",
        this.isLoopbackUrl(this.remoteLlmUrl)
          ? "[generate] Local LLM endpoint unavailable; using in-process generation during cooldown"
          : "[generate] Remote LLM in cooldown, falling back to in-process generation"
      );
    }

    // Local fallback via node-llama-cpp (CPU)
    await this.ensureGenerateModel();

    const context = await this.generateModel!.createContext();
    const sequence = context.getSequence();
    const { LlamaChatSession } = await getNodeLlamaCpp();
    const session = new LlamaChatSession({ contextSequence: sequence });

    let result = "";
    try {
      await session.prompt(prompt, {
        maxTokens,
        temperature,
        signal: options.signal,
        stopOnAbortSignal: true,
        onTextChunk: (text) => {
          result += text;
        },
      });

      return {
        text: result,
        model: this.generateModelUri,
        done: true,
      };
    } finally {
      await context.dispose();
    }
  }

  /**
   * Append ` /no_think` only when the prompt does not already carry it, so a prompt written
   * with an inline suffix (for the local fallback, which gets the prompt verbatim) is not sent
   * a doubled control token.
   */
  private applyNoThinkSuffix(prompt: string): string {
    if (!this.remoteLlmNoThink) return prompt;
    // Detect the control token as a standalone token ANYWHERE, not only terminally: the
    // query-expansion prompt deliberately leads with `/no_think`, so a suffix-only test
    // still doubled it. Requiring a line/whitespace boundary on both sides keeps a path
    // fragment like `foo/no_think` from counting as the control token.
    return /(^|\s)\/no_think(\s|$)/.test(prompt) ? prompt : `${prompt} /no_think`;
  }

  private async generateRemote(
    prompt: string,
    maxTokens: number,
    temperature: number,
    signal?: AbortSignal
  ): Promise<GenerateResult | null> {
    // Re-check: concurrent call may have set cooldown while we were awaited
    if (this.isRemoteLlmDown()) return null;
    try {
      const body: Record<string, unknown> = {
        model: this.remoteLlmModel,
        // Idempotent: several prompts already end with a literal `/no_think` (as of v0.29.0:
        // consolidation x2, entity, intent, deductive-guardrails — decision-extractor and
        // merge-guards moved to the judge module, which owns the token for judge traffic)
        // because the LOCAL fallback receives the prompt directly and needs it inline.
        // Appending unconditionally sent those a doubled suffix. Do not strip the
        // prompt-local ones instead — the local path needs them.
        messages: [{ role: "user", content: this.applyNoThinkSuffix(prompt) }],
        max_tokens: maxTokens,
        temperature,
      };
      if (this.remoteLlmReasoningEffort) {
        body.reasoning_effort = this.remoteLlmReasoningEffort;
      }
      const resp = await modelFetch(buildRemoteChatCompletionsUrl(this.remoteLlmUrl!), {
        method: "POST",
        headers: this.getLlmHeaders(),
        body: JSON.stringify(body),
        signal: this.remoteFetchSignal(signal),
      });

      if (!resp.ok) {
        console.error(`[generate] Remote LLM HTTP ${resp.status}: ${resp.statusText}`);
        // HTTP errors mean the server IS reachable — don't trigger down-cache
        return null;
      }

      const data = await resp.json() as {
        choices: { message: { content: string } }[];
        model?: string;
      };

      return {
        text: data.choices[0]?.message?.content || "",
        model: data.model || this.remoteLlmUrl!,
        done: true,
      };
    } catch (error) {
      if (this.isAbortError(error)) {
        // User/caller cancelled — don't cache as "down"
        return null;
      }
      if (this.isTransportError(error)) {
        this.markRemoteLlmDown();
      } else {
        console.error("[generate] Remote LLM error:", error);
      }
      return null;
    }
  }

  /**
   * Judge-only chat request (v0.29.0). A SEPARATE body builder from generateRemote:
   * system+user role split and optional response_format json_schema. The legacy
   * generateRemote body (one user message + scalars) stays byte-identical for every
   * existing generate() consumer — guarded by a snapshot test. Reuses this instance's
   * transport (URL normalization, Bearer headers, down-cache) only.
   */
  async generateJudgeChat(req: JudgeChatRequest, opts: { signal?: AbortSignal } = {}): Promise<JudgeChatResult> {
    if (!this.remoteLlmUrl) {
      return { ok: false, reason: "unavailable", detail: "no remote LLM URL configured on this instance" };
    }
    if (this.isRemoteLlmDown()) {
      return { ok: false, reason: "unavailable", detail: "remote LLM in failure cooldown" };
    }
    const body: Record<string, unknown> = {
      model: this.remoteLlmModel,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: this.remoteLlmNoThink ? this.applyNoThinkSuffix(req.user) : req.user },
      ],
      max_tokens: req.maxTokens,
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (this.remoteLlmReasoningEffort) body.reasoning_effort = this.remoteLlmReasoningEffort;
    if (req.schema) {
      body.response_format = { type: "json_schema", json_schema: { name: "judge_verdicts", schema: req.schema } };
    }
    try {
      const resp = await modelFetch(buildRemoteChatCompletionsUrl(this.remoteLlmUrl), {
        method: "POST",
        headers: this.getLlmHeaders(),
        body: JSON.stringify(body),
        signal: opts.signal,
      });
      if (!resp.ok) {
        return { ok: false, reason: "http", detail: `HTTP ${resp.status}: ${resp.statusText}` };
      }
      const data = await resp.json() as {
        choices: { message: { content: string }; finish_reason?: string }[];
        model?: string;
      };
      const choice = data.choices?.[0];
      return {
        ok: true,
        text: choice?.message?.content || "",
        model: data.model || this.remoteLlmUrl,
        truncated: choice?.finish_reason === "length",
      };
    } catch (error) {
      if (this.isAbortError(error)) {
        const timedOut =
          (error as { name?: string })?.name === "TimeoutError" ||
          ((opts.signal?.reason as { name?: string } | undefined)?.name === "TimeoutError");
        return { ok: false, reason: timedOut ? "timeout" : "aborted", detail: String(error) };
      }
      if (this.isTransportError(error)) this.markRemoteLlmDown();
      return { ok: false, reason: "unavailable", detail: String(error) };
    }
  }

  private async expandQueryRemote(query: string, includeLexical: boolean, context?: string, intent?: string): Promise<Queryable[]> {
    // QMD-faithful terse prompt. The qmd-query-expansion-1.7B finetune was trained
    // on "/no_think Expand this search query: X" (cf. QMD src/llm.ts:1467). The prior
    // verbose prose prompt was out-of-distribution: the model echoed the template
    // ("lex: keyword search terms (") and leaked </think> (verified live 2026-06-23).
    // (Fork note: our 73tb.24 change made the same terse-prompt fix independently;
    // upstream's shape supersedes it and additionally threads intent/context lines.)
    let prompt = intent
      ? `/no_think Expand this search query: ${query}\nQuery intent: ${intent}`
      : `/no_think Expand this search query: ${query}`;
    if (context) prompt += `\nContext: ${context}`;

    const result = await this.generateRemote(prompt, 500, 0.7);
    if (!result?.text) {
      return expansionFallback(query, includeLexical);
    }

    const lines = result.text.trim().split("\n");
    const parsed: Queryable[] = lines.map(line => {
      const colonIdx = line.indexOf(":");
      if (colonIdx === -1) return null;
      const type = line.slice(0, colonIdx).trim();
      if (type !== 'lex' && type !== 'vec' && type !== 'hyde') return null;
      const text = line.slice(colonIdx + 1).trim();
      if (!text) return null;
      return { type: type as QueryType, text };
    }).filter((q): q is Queryable => q !== null);

    // Drop template residue / <think> leaks / dups, then scope to requested types.
    const cleaned = sanitizeExpandedQueries(parsed);
    const scoped = includeLexical ? cleaned : cleaned.filter(q => q.type !== 'lex');
    if (scoped.length === 0) return expansionFallback(query, includeLexical);
    return scoped;
  }

  async modelExists(modelUri: string): Promise<ModelInfo> {
    // For HuggingFace URIs, we assume they exist
    // For local paths, check if file exists
    if (modelUri.startsWith("hf:")) {
      return { name: modelUri, exists: true };
    }

    const exists = existsSync(modelUri);
    return {
      name: modelUri,
      exists,
      path: exists ? modelUri : undefined,
    };
  }

  // ==========================================================================
  // High-level abstractions
  // ==========================================================================

  async expandQuery(query: string, options: { context?: string, includeLexical?: boolean, intent?: string } = {}): Promise<Queryable[]> {
    const includeLexical = options.includeLexical ?? true;
    const context = options.context;
    const intent = options.intent;

    // Remote LLM path — no grammar constraint, parse output instead
    if (this.remoteLlmUrl && !this.isRemoteLlmDown()) {
      const result = await this.expandQueryRemote(query, includeLexical, context, intent);
      // Check if transport failure set cooldown during this call
      if (!this.isRemoteLlmDown()) return result;
      // Transport failure — fall through to local grammar path
    }

    // Remote is in cooldown (pre-existing or just set) — fall through to local
    if (this.remoteLlmUrl && this.isRemoteLlmDown()) {
      if (process.env.CLAWMEM_NO_LOCAL_MODELS === "true") {
        // Can't fall back to local inference — return the typed passthrough set
        return expansionFallback(query, includeLexical);
      }
      this.noteRemoteFallback(
        "llm",
        this.isLoopbackUrl(this.remoteLlmUrl)
          ? "[expandQuery] Local LLM endpoint unavailable; using in-process grammar expansion during cooldown"
          : "[expandQuery] Remote LLM in cooldown, falling back to in-process grammar expansion"
      );
    }

    const llama = await this.ensureLlama();
    await this.ensureGenerateModel();

    const grammar = await llama.createGrammar({
      grammar: `
        root ::= line+
        line ::= type ": " content "\\n"
        type ::= "lex" | "vec" | "hyde"
        content ::= [^\\n]+
      `
    });

    const prompt = `You are a search query optimization expert. Your task is to improve retrieval by rewriting queries and generating hypothetical documents.

Original Query: ${query}
${intent ? `\nQuery intent: ${intent}` : ""}
${context ? `Additional Context, ONLY USE IF RELEVANT:\n\n<context>${context}</context>` : ""}

## Step 1: Query Analysis
Identify entities, search intent, and missing context.

## Step 2: Generate Hypothetical Document
Write a focused sentence passage that would answer the query. Include specific terminology and domain vocabulary.

## Step 3: Query Rewrites
Generate 2-3 alternative search queries that resolve ambiguities. Use terminology from the hypothetical document.

## Step 4: Final Retrieval Text
Output exactly 1-3 'lex' lines, 1-3 'vec' lines, and MAX ONE 'hyde' line.

<format>
lex: {single search term}
vec: {single vector query}
hyde: {complete hypothetical document passage from Step 2 on a SINGLE LINE}
</format>

<example>
Example (FOR FORMAT ONLY - DO NOT COPY THIS CONTENT):
lex: example keyword 1
lex: example keyword 2
vec: example semantic query
hyde: This is an example of a hypothetical document passage that would answer the example query. It contains multiple sentences and relevant vocabulary.
</example>

<rules>
- DO NOT repeat the same line.
- Each 'lex:' line MUST be a different keyword variation based on the ORIGINAL QUERY.
- Each 'vec:' line MUST be a different semantic variation based on the ORIGINAL QUERY.
- The 'hyde:' line MUST be the full sentence passage from Step 2, but all on one line.
- DO NOT use the example content above.
${!includeLexical ? "- Do NOT output any 'lex:' lines" : ""}
</rules>

Final Output:`;

    // Create fresh context for each call
    const genContext = await this.generateModel!.createContext();
    const sequence = genContext.getSequence();
    const { LlamaChatSession } = await getNodeLlamaCpp();
    const session = new LlamaChatSession({ contextSequence: sequence });

    try {
      const result = await session.prompt(prompt, {
        grammar,
        maxTokens: 1000,
        temperature: 1,
      });

      const lines = result.trim().split("\n");
      const parsed: Queryable[] = lines.map(line => {
        const colonIdx = line.indexOf(":");
        if (colonIdx === -1) return null;
        const type = line.slice(0, colonIdx).trim();
        if (type !== 'lex' && type !== 'vec' && type !== 'hyde') return null;
        const text = line.slice(colonIdx + 1).trim();
        return { type: type as QueryType, text };
      }).filter((q): q is Queryable => q !== null);

      // Same guard as the remote path — drop residue/dups, scope to requested types.
      const cleaned = sanitizeExpandedQueries(parsed);
      const scoped = includeLexical ? cleaned : cleaned.filter(q => q.type !== 'lex');
      if (scoped.length === 0) return expansionFallback(query, includeLexical);
      return scoped;
    } catch (error) {
      console.error("Structured query expansion failed:", error);
      return expansionFallback(query, includeLexical);
    } finally {
      await genContext.dispose();
    }
  }

  async rerank(
    query: string,
    documents: RerankDocument[],
    options: RerankOptions = {}
  ): Promise<RerankResult> {
    // master-harness-zz3nx: fail fast BEFORE touching node-llama-cpp. Under the knob every
    // local model load throws in resolveModel() anyway, but only after the native module
    // import + getLlama() (~1s); the caller degrades on this throw exactly as before.
    if (process.env.CLAWMEM_NO_LOCAL_MODELS === "true") {
      throw new Error(
        "Local rerank blocked (CLAWMEM_NO_LOCAL_MODELS=true) and no remote reranker scored the batch. Set CLAWMEM_RERANK_URL to use a GPU reranker."
      );
    }
    const context = await this.ensureRerankContext();

    // Build a map from document text to original indices (for lookup after sorting)
    const textToDoc = new Map<string, { file: string; index: number }>();
    documents.forEach((doc, index) => {
      textToDoc.set(doc.text, { file: doc.file, index });
    });

    // Extract just the text for ranking
    const texts = documents.map((doc) => doc.text);

    // Use the proper ranking API - returns [{document: string, score: number}] sorted by score
    const ranked = await context.rankAndSort(query, texts);

    // Map back to our result format using the text-to-doc map
    const results: RerankDocumentResult[] = ranked.map((item: { document: string; score: number }) => {
      const docInfo = textToDoc.get(item.document)!;
      return {
        file: docInfo.file,
        score: item.score,
        index: docInfo.index,
      };
    });

    return {
      results,
      model: this.rerankModelUri,
    };
  }

  async dispose(): Promise<void> {
    // Prevent double-dispose
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    // Clear inactivity timer
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }

    // Disposing llama cascades to models and contexts automatically
    // See: https://node-llama-cpp.withcat.ai/guide/objects-lifecycle
    // Note: llama.dispose() can hang indefinitely, so we use a timeout
    if (this.llama) {
      const disposePromise = this.llama.dispose();
      const timeoutPromise = new Promise<void>((resolve) => setTimeout(resolve, 1000));
      await Promise.race([disposePromise, timeoutPromise]);
    }

    // Clear references
    this.embedContext = null;
    this.embedModel = null;
    this.rerankContext = null;
    this.generateModel = null;
    this.rerankModel = null;
    this.llama = null;

    // Clear any in-flight load promises
    this.embedModelLoadPromise = null;
    this.generateModelLoadPromise = null;
    this.rerankModelLoadPromise = null;
  }
}

// =============================================================================
// Singleton for default LlamaCpp instance
// =============================================================================

let defaultLlamaCpp: LlamaCpp | null = null;

/**
 * Get the default LlamaCpp instance (creates one if needed).
 * Reads CLAWMEM_EMBED_URL, CLAWMEM_EMBED_API_KEY, CLAWMEM_EMBED_MODEL env vars.
 *
 * Cloud embedding providers (set CLAWMEM_EMBED_API_KEY + CLAWMEM_EMBED_URL):
 *   OpenAI:   CLAWMEM_EMBED_URL=https://api.openai.com  CLAWMEM_EMBED_MODEL=text-embedding-3-small
 *   Voyage:   CLAWMEM_EMBED_URL=https://api.voyageai.com CLAWMEM_EMBED_MODEL=voyage-4-large
 *   Jina:     CLAWMEM_EMBED_URL=https://api.jina.ai     CLAWMEM_EMBED_MODEL=jina-embeddings-v3
 *   Cohere:   CLAWMEM_EMBED_URL=https://api.cohere.com   CLAWMEM_EMBED_MODEL=embed-v4.0
 */
let _apiKeyLocalhostWarned = false;

export function getDefaultLlamaCpp(): LlamaCpp {
  if (!defaultLlamaCpp) {
    const embedUrl = process.env.CLAWMEM_EMBED_URL || undefined;
    const embedApiKey = process.env.CLAWMEM_EMBED_API_KEY || undefined;

    // Warn once if API key is set but URL points to localhost
    if (embedApiKey && embedUrl && !_apiKeyLocalhostWarned) {
      const lower = embedUrl.toLowerCase();
      if (lower.includes("localhost") || lower.includes("127.0.0.1")) {
        console.warn(
          "[clawmem] Warning: CLAWMEM_EMBED_API_KEY is set but CLAWMEM_EMBED_URL points to " +
          `${embedUrl}. API key will be sent as Bearer token to local server. ` +
          "If this is intentional (local gateway), ignore this warning."
        );
        _apiKeyLocalhostWarned = true;
      }
    }

    defaultLlamaCpp = new LlamaCpp({
      remoteEmbedUrl: embedUrl,
      remoteEmbedApiKey: embedApiKey,
      remoteEmbedModel: process.env.CLAWMEM_EMBED_MODEL || undefined,
      remoteLlmUrl: process.env.CLAWMEM_LLM_URL || undefined,
      remoteLlmApiKey: process.env.CLAWMEM_LLM_API_KEY || undefined,
      remoteLlmModel: process.env.CLAWMEM_LLM_MODEL?.trim() || undefined,
      remoteLlmReasoningEffort: process.env.CLAWMEM_LLM_REASONING_EFFORT || undefined,
      remoteLlmNoThink: (() => {
        const raw = (process.env.CLAWMEM_LLM_NO_THINK || "").trim().toLowerCase();
        if (!raw) return undefined;
        return !["0", "false", "no", "off"].includes(raw);
      })(),
    });
  }
  return defaultLlamaCpp;
}

/**
 * Set a custom default LlamaCpp instance (useful for testing)
 */
export function setDefaultLlamaCpp(llm: LlamaCpp | null): void {
  defaultLlamaCpp = llm;
}

/**
 * Dispose the default LlamaCpp instance if it exists.
 * Call this before process exit to prevent NAPI crashes.
 */
export async function disposeDefaultLlamaCpp(): Promise<void> {
  if (defaultLlamaCpp) {
    await defaultLlamaCpp.dispose();
    defaultLlamaCpp = null;
  }
}
