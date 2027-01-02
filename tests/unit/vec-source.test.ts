import { describe, expect, it } from "bun:test";
import { buildNearestQuery, nearestEfSearch } from "../../src/pg/nearest.ts";
import { PostgresRest, VEC_PG_BUDGET_DEFAULT_MS, VEC_PG_CONNECT_DEFAULT_MS, vecPostgresSettings } from "../../src/vec-source.ts";

describe("vecPostgresSettings (vn4rz.174)", () => {
  it("is off unless the source is exactly postgres", () => {
    for (const v of [undefined, "", "  ", "sqlite", "SQLite", "postgress", "1", "true"]) {
      expect(vecPostgresSettings({ CLAWMEM_VEC_SOURCE: v })).toBeNull();
    }
    expect(vecPostgresSettings({ CLAWMEM_VEC_SOURCE: " Postgres " })).toEqual({ budgetMs: VEC_PG_BUDGET_DEFAULT_MS, connectMs: VEC_PG_CONNECT_DEFAULT_MS, privateCollections: [] });
  });

  it("takes a positive whole budget and keeps the default for anything else", () => {
    const budget = (v: string) => vecPostgresSettings({ CLAWMEM_VEC_SOURCE: "postgres", CLAWMEM_VEC_PG_BUDGET_MS: v })!.budgetMs;
    expect(budget("250")).toBe(250);
    for (const v of ["", "0", "-5", "1.5", "800ms", "99999999"]) expect(budget(v)).toBe(VEC_PG_BUDGET_DEFAULT_MS);
  });

  it("reads the private collections as a list", () => {
    expect(vecPostgresSettings({ CLAWMEM_VEC_SOURCE: "postgres", CLAWMEM_VEC_PG_PRIVATE_COLLECTIONS: " monchujo, ,b " })!.privateCollections).toEqual(["monchujo", "b"]);
  });
});

describe("buildNearestQuery", () => {
  it("returns no text, title or checksum", () => {
    for (const tier of ["documents", "transcripts"] as const) {
      for (const exact of [true, false]) {
      const sql = buildNearestQuery(tier, 768, true, exact);
      expect(sql.slice(sql.lastIndexOf("SELECT d."))).toStartWith("SELECT d.collection, d.path, near.seq, near.distance, (SELECT count(*)::int FROM near) AS passages\n");
      expect(sql).not.toContain("content.doc");
      }
    }
  });
});

it("nearestEfSearch stays in pgvector's range", () => {
  expect([1, 180, 5000].map(nearestEfSearch)).toEqual([100, 180, 1000]);
});

describe("PostgresRest", () => {
  it("rests a minute after three failures in a row, then allows three more", () => {
    let t = 0;
    const rest = new PostgresRest(() => t);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 3; i++) {
        expect(rest.resting()).toBe(false);
        rest.hear("postgres_fallback");
      }
      expect(rest.resting()).toBe(true);
      t += 59_999;
      rest.hear("postgres_skipped"); // a skipped search is no failure and does not lengthen the rest
      expect(rest.resting()).toBe(true);
      t += 1;
    }
    expect(rest.resting()).toBe(false);
  });

  it("failures of searches already on their way do not lengthen the rest or count for the next", () => {
    let t = 0;
    const rest = new PostgresRest(() => t);
    for (let i = 0; i < 3; i++) rest.hear("postgres_fallback");
    t = 4_000;
    for (let i = 0; i < 5; i++) rest.hear("postgres_fallback");
    t = 60_000;
    expect(rest.resting()).toBe(false);
    for (let i = 0; i < 2; i++) rest.hear("postgres_fallback");
    expect(rest.resting()).toBe(false);
  });

  it("an answer in between starts the count again", () => {
    const rest = new PostgresRest(() => 0);
    for (const r of ["postgres_fallback", "postgres_fallback", "postgres", "postgres_fallback", "postgres_fallback"] as const) rest.hear(r);
    expect(rest.resting()).toBe(false);
  });
});
