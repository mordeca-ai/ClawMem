-- 016_content_vectors_transcript_hnsw.sql: the index that lets recall search transcripts
-- (master-harness-vn4rz.174).
--
-- Migration 012 indexes the vectors of documents. This one indexes all the others, which are the
-- transcripts of the origin tier. Until now no reader searched them in Postgres.
--
-- HALF PRECISION: 16 bits for each number halve the index (about 1 GB instead of 2 for 542,713
-- vectors on 2027-01-01, calculated). The stored vectors keep full precision. src/pg/nearest.ts
-- orders by the same expression; any other spelling does not use this index.
--
-- RUN IT WHEN NO LOAD RUNS. It reads the whole table and takes processor time for many minutes.
-- CONCURRENTLY: readers and writers go on meanwhile. A failed build leaves an INVALID index, which
-- src/pg/migrate.ts refuses to record.
--
-- ROLLBACK: first unset CLAWMEM_VEC_SOURCE in every service, then
-- DROP INDEX CONCURRENTLY IF EXISTS content_vectors_embedding_transcript_hnsw_idx;
-- DELETE FROM schema_migrations WHERE version = '016_content_vectors_transcript_hnsw';
-- clawmem:no-transaction

CREATE INDEX CONCURRENTLY IF NOT EXISTS content_vectors_embedding_transcript_hnsw_idx
  ON content_vectors USING hnsw ((embedding::halfvec(:EMBED_DIM)) halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 128)
  WHERE NOT doc_tier;
