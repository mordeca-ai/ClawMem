/**
 * An index with one planted session for the closed-collection tests (master-harness-4k2sd.2).
 *
 * `monchujo` holds documents a reader must not see once the collection is closed. They are planted
 * where every command, hook, route and tool that could show them would: as decision, handoff, hub and
 * so on, due for review, archived, low in confidence with a twin, in the session log, in the
 * co-activations, in the triples and in the causal audit. Every planted text, title and path carries
 * one of PLANTED, so "nothing planted came back" is one check over the raw output.
 * All words are made up.
 */
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalDocId, createStore, type Store } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import { updateProfile } from "../../src/profile.ts";
import { fakeEmbedVector } from "./fake-embed-server.ts";

export const REPO_ROOT = new URL("../..", import.meta.url).pathname;
export const CLOSED = "monchujo";
export const QUERY = "ferry timetable";
export const PLANTED = ["zorblatt", "wumpletitle", "plantedpath"];
export const PLANTED_DOC = "plantedpath-session.md";
export const FOCUS_SESSION = "closed-fixture-session";
export const EMBED_MODEL = "fake-embed-a";
export const EMBED_DIM = 320;

/** The planted markers that appear in `text`; [] is what a closed collection must give. */
export const plantedIn = (text: string): string[] =>
  PLANTED.filter((marker) => text.toLowerCase().includes(marker));

export type Seed = {
  collection: string;
  path: string;
  title: string;
  body: string;
  type?: string;
  daysOld?: number;
  confidence?: number;
  reviewBy?: string;
  vector?: boolean;
};

/** The day the recorded output belongs to. */
export const GOLDEN_DAY = Date.UTC(2026, 11, 20);

/** Run `fn` with the clock at `ms`: a profile takes only the progress notes of its last 7 days. */
function atTime<T>(ms: number, fn: () => T): T {
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args: unknown[]) {
      // @ts-expect-error the overloads of Date take any of these
      super(...(args.length === 0 ? [ms] : args));
    }
    static override now(): number {
      return ms;
    }
  } as DateConstructor;
  try {
    return fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

export function seedDoc(
  store: Store,
  d: Seed,
  day: number = GOLDEN_DAY,
): { id: number; hash: string } {
  const hash = hashContent(d.body);
  const at = new Date(day - (d.daysOld ?? 0) * 86_400_000).toISOString();
  store.insertContent(hash, d.body, at);
  store.insertDocument(d.collection, d.path, d.title, hash, at, at);
  const { id } = store.db
    .prepare("SELECT id FROM documents WHERE collection = ? AND path = ?")
    .get(d.collection, d.path) as { id: number };
  store.updateDocumentMeta(id, {
    content_type: d.type ?? "note",
    confidence: d.confidence ?? 0.8,
    ...(d.reviewBy ? { review_by: d.reviewBy } : {}),
  });
  if (d.vector !== false) {
    store.ensureVecTable(EMBED_DIM);
    store.insertEmbedding(
      hash,
      0,
      0,
      new Float32Array(fakeEmbedVector(`${d.title} ${d.body}`, EMBED_DIM)),
      EMBED_MODEL,
      at,
      "full",
      undefined,
      canonicalDocId(d.collection, d.path),
    );
    store.markEmbedSynced(hash);
  }
  return { id, hash };
}

export type Fixture = { root: string; db: string; env: Record<string, string> };

/** Environment of a hermetic child process: nothing of the host's ClawMem, home included. */
export function fixtureEnv(root: string, embedUrl: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(CLAWMEM_|CLAUDE_|INDEX_PATH$|NODE_ENV$)/.test(k)) env[k] = v;
  }
  return {
    ...env,
    HOME: join(root, "home"),
    NO_COLOR: "1",
    INDEX_PATH: join(root, "index.sqlite"),
    CLAWMEM_CONFIG_DIR: join(root, "config"),
    CLAWMEM_FOCUS_ROOT: join(root, "sessions"),
    CLAWMEM_EMBED_URL: embedUrl,
    CLAWMEM_RERANK_URL: embedUrl,
    CLAWMEM_NO_LOCAL_MODELS: "true",
    CLAWMEM_QUERY_EXPAND: "off",
    XDG_RUNTIME_DIR: join(root, "run"),
  };
}

export function writeConfig(root: string, collections: string[]): void {
  mkdirSync(join(root, "config"), { recursive: true });
  const lines = ["collections:"];
  for (const name of collections) {
    mkdirSync(join(root, "files", name), { recursive: true });
    lines.push(`  ${name}:`, `    path: ${join(root, "files", name)}`, '    pattern: "**/*.md"');
  }
  lines.push(
    "lifecycle:",
    "  archive_after_days: 90",
    "  type_overrides: {}",
    "  purge_after_days: null",
    "  exempt_collections: []",
    "  dry_run: false",
    "",
  );
  writeFileSync(join(root, "config", "config.yaml"), lines.join("\n"));
}

/**
 * `day` is when the newest document was written: yesterday, because several commands show only the
 * last days. The recorded output needs GOLDEN_DAY.
 */
export function buildFixture(
  root: string,
  embedUrl: string,
  day: number = Date.now() - 86_400_000,
): Fixture {
  const now = new Date(day).toISOString();
  const seed = (d: Seed) => seedDoc(store, d, day);
  for (const dir of ["home", "sessions", "files", "run"])
    mkdirSync(join(root, dir), { recursive: true });
  writeConfig(root, ["docs", "notes", CLOSED]);
  const db = join(root, "index.sqlite");
  const store = createStore(db);

  const open: Seed[] = [];
  for (let i = 0; i < 12; i++) {
    open.push({
      collection: i % 2 ? "notes" : "docs",
      path: `harbour-${i}.md`,
      title: `Harbour note ${i}`,
      body: `# Harbour note ${i}\n\n${`${QUERY} `.repeat(1 + (i % 4))}\nberth ${i} by the quay\n`,
      type: i === 0 ? "decision" : "note",
      daysOld: i,
    });
  }
  // The same text in an open and in the closed collection: only the open path may show.
  const twin = `# Shared page\n\n${QUERY} for the shared page\n`;
  open.push({ collection: "docs", path: "shared-page.md", title: "Shared page", body: twin });
  for (const d of open) seed(d);

  const planted = (path: string, extra: Partial<Seed>, words = ""): Seed => ({
    collection: CLOSED,
    path: `plantedpath-${path}.md`,
    title: `Wumpletitle ${path}`,
    body: `# Wumpletitle ${path}\n\n${`${QUERY} `.repeat(6)}\nzorblatt spoke about the ${path} ${words}\n`,
    ...extra,
  });
  const main = seed(planted("session", { type: "decision" }));
  const types = ["handoff", "antipattern", "preference", "problem", "deductive", "hub", "progress"];
  for (const type of types) seed(planted(type, { type }));
  seed(planted("review", { reviewBy: "2026-01-05" }));
  seed(planted("old", { daysOld: 400 }));
  const pair = "alpha bravo charlie delta echoes foxtrot golfing hotel india juliet";
  const weak = planted(
    "weak",
    { confidence: 0.2, title: "Wumpletitle quintessor borogove mimsy" },
    pair,
  );
  const kept = planted(
    "kept",
    { confidence: 0.9, title: "Wumpletitle quintessor borogove mimsy" },
    pair,
  );
  seed(weak);
  seed({ ...kept, body: `${kept.body}once more\n` });
  const archived = seed(planted("archived", {}, "attic"));
  store.archiveDocuments([archived.id]);
  store.insertDocument(
    CLOSED,
    "plantedpath-shared.md",
    "Wumpletitle shared",
    hashContent(twin),
    now,
    now,
  );
  // Not embedded yet, so `embed` names it in its log.
  seed(planted("pending", { vector: false }));

  store.insertSession("plantedpath-log", now, "host");
  store.updateSession("plantedpath-log", {
    endedAt: now,
    handoffPath: `${CLOSED}/plantedpath-handoff.md`,
    summary: "zorblatt summary",
  });
  store.db
    .prepare("INSERT INTO co_activations VALUES (?, ?, 5, ?)")
    .run(`${CLOSED}/${PLANTED_DOC}`, "docs/harbour-0.md", now);
  store.db
    .prepare(
      "INSERT INTO causal_runs (run_key, source, mode, outcome, started_at) VALUES ('run-1', 'cli', 'shadow', 'ok', ?)",
    )
    .run(now);
  store.db
    .prepare(
      "INSERT INTO causal_run_events (run_id, scope, event_type, detail, created_at) VALUES (1, 'pair', 'placeholder_reasoning', 'inkwell detail', ?)",
    )
    .run(now);
  store.db
    .prepare(
      "INSERT INTO memory_relations (source_id, target_id, relation_type, weight, metadata, created_at) VALUES (?, 1, 'causal', 0.9, 'zorblatt metadata', ?)",
    )
    .run(main.id, now);
  store.db
    .prepare(
      "INSERT INTO entity_nodes (entity_id, entity_type, name, created_at, vault) VALUES ('default:project:quayside', 'project', 'Quayside', ?, 'default')",
    )
    .run(now);
  store.db
    .prepare(
      "INSERT INTO entity_triples (subject_entity_id, predicate, object_literal, source_doc_id) VALUES ('default:project:quayside', 'uses', 'zorblatt', ?)",
    )
    .run(main.id);
  // Their stored fingerprints are stale, so the vector sample of `doctor` names a planted path.
  store.db
    .prepare(
      "UPDATE content_vectors SET embed_input_fp = 'stale' WHERE canonical_id IS NOT NULL AND hash IN (SELECT hash FROM documents WHERE path LIKE 'plantedpath-%' AND path != 'plantedpath-shared.md')",
    )
    .run();
  // Built while the collection was open: the stored profile quotes it.
  atTime(day + 86_400_000, () => updateProfile(store));
  store.saveMemory({
    collection: "_clawmem",
    path: "diary/one.md",
    title: "Inkwell diary entry",
    body: "quiet day",
    contentType: "note",
    confidence: 0.7,
    semanticPayload: "diary one",
  });
  // Both were written with the wall clock, and scores carry a recency part.
  store.db
    .prepare(
      "UPDATE documents SET created_at = ?, modified_at = ?, last_accessed_at = ? WHERE collection = '_clawmem'",
    )
    .run(now, now, now);
  store.close();

  // One file whose frontmatter does not parse: the indexer names it in a warning.
  writeFileSync(
    join(root, "files", CLOSED, "plantedpath-broken.md"),
    "---\ntitle: [\n---\n\nplain words\n",
  );
  writeFileSync(join(root, "files", "docs", "quay.md"), "# Quay\n\nplain words\n");
  return { root, db, env: fixtureEnv(root, embedUrl) };
}

/** An own copy, for a command that changes the index. */
export function copyFixture(from: Fixture, to: string, embedUrl: string): Fixture {
  cpSync(from.root, to, { recursive: true });
  writeConfig(to, ["docs", "notes", CLOSED]);
  return { root: to, db: join(to, "index.sqlite"), env: fixtureEnv(to, embedUrl) };
}

export type Run = { code: number; stdout: string; stderr: string; all: string };

export async function clawmem(
  fixture: Fixture,
  args: string[],
  opts: { env?: Record<string, string>; stdin?: string; preload?: string } = {},
): Promise<Run> {
  const preload = opts.preload ? ["--preload", opts.preload] : [];
  const proc = Bun.spawn(
    [process.execPath, ...preload, join(REPO_ROOT, "src/clawmem.ts"), ...args],
    {
      cwd: fixture.root,
      env: { ...fixture.env, ...opts.env },
      stdin: new Blob([opts.stdin ?? ""]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr, all: stdout + stderr };
}

/** Marker on or off, straight in the index. */
export function mark(fixture: Fixture, closed: boolean, name: string = CLOSED): void {
  const store = createStore(fixture.db);
  if (closed) store.setVaultFlag(`closed_collection:${name}`, "1");
  else store.clearVaultFlag(`closed_collection:${name}`);
  store.close();
}

export type Serve = {
  base: string;
  proc: ReturnType<typeof Bun.spawn>;
  stderr: () => string;
  stop: () => Promise<void>;
};

/** The real `clawmem serve` on a free port. */
export async function startServe(
  fixture: Fixture,
  opts: { env?: Record<string, string>; preload?: string; cli?: string } = {},
): Promise<Serve> {
  const preload = opts.preload ? ["--preload", opts.preload] : [];
  const proc = Bun.spawn(
    [
      process.execPath,
      ...preload,
      opts.cli ?? join(REPO_ROOT, "src/clawmem.ts"),
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
    ],
    { cwd: fixture.root, env: { ...fixture.env, ...opts.env }, stdout: "pipe", stderr: "pipe" },
  );
  let err = "";
  void (async () => {
    for await (const c of proc.stderr as ReadableStream<Uint8Array>)
      err += new TextDecoder().decode(c);
  })();
  let out = "";
  let base = "";
  for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
    out += new TextDecoder().decode(chunk);
    const port = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (port) {
      base = `http://127.0.0.1:${port}`;
      break;
    }
  }
  if (!base) throw new Error(`serve ended without a port (exit ${await proc.exited}): ${err}`);
  return {
    base,
    proc,
    stderr: () => err,
    stop: async () => {
      proc.kill();
      await proc.exited;
    },
  };
}

export const postQuery = (base: string, body: Record<string, unknown>): Promise<Response> =>
  fetch(`${base}/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
