import { describe, it, expect } from "bun:test";

/**
 * master-harness-vn4rz.156: a VECTOR hit on the `full` fragment is length-normalized like a hit
 * on any other fragment. Length normalization exists to penalize keyword density in FTS hits; a
 * cosine match has none. Before this fix the `full` fragment was excluded from the fragment cap
 * (fork 9554def), so a 5 KB memory whose whole-document embedding was the best match of all
 * scoped candidates (search 0.781) took the whole-body factor 0.374 and fell to rank 145 behind
 * a short hub (search 0.352, factor 0.929).
 */

import { applyCompositeScoring, type EnrichedResult } from "../../src/memory.ts";

const NOW = new Date("2026-08-06T12:00:00.000Z");
const FRESH = "2026-08-06T11:00:00.000Z";

let seq = 0;
function mkResult(overrides: Partial<EnrichedResult> = {}): EnrichedResult {
  seq += 1;
  const path = overrides.displayPath ?? `memory-topics/doc-${seq}.md`;
  return {
    filepath: `clawmem://${path}`,
    displayPath: path,
    title: `Doc ${seq}`,
    score: 0.5,
    body: "body text",
    contentType: "note",
    modifiedAt: FRESH,
    authoredAt: null,
    accessCount: 0,
    confidence: 0.5,
    qualityScore: 0.5,
    pinned: false,
    context: null,
    hash: `hash-${seq}`,
    docid: `docid-${seq}`,
    collectionName: "memory-topics",
    bodyLength: 500,
    source: "fts",
    lastAccessedAt: null,
    duplicateCount: 1,
    revisionCount: 1,
    ...overrides,
  };
}

const explain = (r: EnrichedResult) =>
  applyCompositeScoring([r], "own the corpus over the live api", undefined, { now: NOW, explain: true })[0]!;

describe("vector hits on the full fragment are length-normalized like other fragments (vn4rz.156)", () => {
  const LONG = 5095;

  it("a full-fragment vec hit takes the same length factor as a section-fragment vec hit", () => {
    const full = explain(mkResult({ source: "vec", fragmentType: "full", bodyLength: LONG, score: 0.78 }));
    const section = explain(mkResult({ source: "vec", fragmentType: "section", bodyLength: LONG, score: 0.78 }));
    expect(full.rankBreakdown!.lengthFactor).toBe(section.rankBreakdown!.lengthFactor);
    expect(full.compositeScore).toBe(section.compositeScore);
  });

  it("an FTS hit on the same long body keeps the whole-body penalty", () => {
    const fts = explain(mkResult({ source: "fts", bodyLength: LONG, score: 0.78 }));
    const full = explain(mkResult({ source: "vec", fragmentType: "full", bodyLength: LONG, score: 0.78 }));
    // 1 / (1 + 0.5 * log2(5095 / 500)) = 0.374: keyword density still counts against FTS.
    expect(fts.rankBreakdown!.lengthFactor).toBeCloseTo(0.374, 3);
    expect(full.rankBreakdown!.lengthFactor).toBeGreaterThan(fts.rankBreakdown!.lengthFactor);
  });

  it("the measured case: the strongest cosine match on a long body outranks a weak short hub", () => {
    const target = mkResult({
      displayPath: "memory-topics/feedback_own_the_corpus_over_live_api.md",
      source: "vec", fragmentType: "full", bodyLength: LONG, score: 0.781,
    });
    const hub = mkResult({
      displayPath: "memory-topics/project_recipe_hub.md",
      source: "vec", fragmentType: "full", bodyLength: 556, score: 0.352,
    });
    const ranked = applyCompositeScoring([hub, target], "own the corpus over the live api", undefined, {
      now: NOW,
      explain: true,
    });
    expect(ranked[0]!.displayPath).toBe(target.displayPath);
    const b = ranked[0]!.rankBreakdown!;
    // The explain identity still holds for the re-normalized hit.
    const reproduced =
      (b.weightedBlend * b.qualityMultiplier * b.lengthFactor * b.frequencyBoostMultiplier *
        b.canonicalMultiplier + b.pinBoost) * b.coActivationMultiplier;
    expect(Math.abs(reproduced - ranked[0]!.compositeScore)).toBeLessThan(1e-9);
  });
});
