# Hybrid fact recall evaluation

Run `bun scripts/eval/hybrid-recall/run.ts 10` from the repository root.
The fixed fictional corpus has 60 facts and 25 labeled questions covering
lexical ambiguity, entity-linked deadlines, and relative dates. Expected hits
were written before the first run. `results.json` preserves each query's first
result list and aggregate nearest-rank latency over ten rounds (250 searches).

The before path is the previous 100-candidate confidence inventory followed by
0.65 term overlap + 0.35 confidence, with the core-priority bonus. The after
path calls the production hybrid service against a local Postgres with the
real migrations, entity resolutions and edges. Both return five results.
MRR@5 assigns zero to a hit absent from the returned five. All fixtures use
fictional organizations; the evaluator makes no network calls or live writes.

The local result is recall@5 0.80 → 1.00 and MRR@5 0.491 → 0.667. Consult the
saved result for exact p50/p95 values. These are local query/orchestration
latencies, excluding Cloudflare, authentication and transport. Semantic recall
and AI reranking are unavailable in this offline run; it proves the lexical,
graph and temporal combination, not remote model quality or live p95.
The service tests separately cover parallel starts, hung providers, reranker
fallback, canonical hydration and the total deadline.

Fusion gives confidence-ordered graph expansion half weight; query-ranked
lexical, semantic and temporal arms keep full weight, so graph inventory order
cannot overrule a stronger lexical match.

`shared-results.json` records the 120-fact, 40-query
[memory bench](../memory-bench/README.md) run on the same two rankers:

| Metric                      | Before | Hybrid |
| --------------------------- | -----: | -----: |
| Recall@5                    |  0.825 |  1.000 |
| MRR@5                       |  0.775 |  0.875 |
| Invalid facts surfaced      |      0 |      0 |
| Cross-tenant facts surfaced |      0 |      0 |
| Local p50, ms               |   1.16 |   2.22 |
| Local p95, ms               |   2.78 |   3.44 |

The time budgets for each arm, hydration and reranking are constants in
`apps/api/src/services/memory-hybrid-recall.ts`. These bounds are fallback
behavior, not measured live latency or model quality.
