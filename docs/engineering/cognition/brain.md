---
summary: "Brain storage roles, the single write boundary, admission and supersession, recall rules, and Neo4j projection invariants"
read_when:
  - Updating brain writes, retrieval, memory feedback, or fact lifecycle behavior
  - Checking how long-term memory differs from chat logs and projections
title: "Brain and memory"
---

# Brain and memory

The brain is a tedi's long-term, attributable memory: compact facts with
provenance and lifecycle, not a chat archive. D1 is the source of truth; R2
holds referenced payloads; Cloudflare Agent Memory and Neo4j are rebuildable
read models. Memory survives runtime replacement, so no runtime-local file,
SDK Session block, or `agent_memory_*` tool is ever the brain.

Schema: `packages/db/src/schema/memory-facts.ts`,
`packages/db/src/schema/memory-edges.ts`, and
`packages/db/src/schema/memory-entities.ts`. Lifecycle logic:
`packages/db/src/queries/fact-lifecycle.ts`. Write quality:
`apps/api/src/services/brain-write-quality.ts`.

## Write path

`memory_learn` is the only write boundary for long-term facts.

```text
producer -> quality envelope -> graph-linkage admission -> memory_learn
  -> D1 fact + edges (+ graph_projection_outbox rows, same batch)
  -> Agent Memory projection (session fact:{factId}, background)
  -> leased outbox drain -> Neo4j
```

- **Admission.** A fact enters at normal confidence only if it links to
  existing knowledge (explicit edge, stable topic key, or same-domain overlap).
  Unlinked facts still enter, but on 7-day probation with confidence capped at
  0.5; a later vector pass may upgrade them.
- **Enforcement keys on the authenticated caller class, not payload labels.**
  Every agent-authenticated write is enforced however it labels its `source`;
  user JWT and API-key callers are enforced only for `afterTurn` writes
  (`shouldEnforceFactAdmission`).
- For `afterTurn` facts the user turn is passed as request-only source text to
  `apps/api/src/services/jev-memory-quality.ts`, so an extracted fact cannot
  validate itself. Only a digest and the verdict are stored.
- **Supersession.** Stateful claims (credential state, inventory,
  reachability) carry stable topic keys such as
  `org:<orgSlug>.connector.<appSlug>.credential_state`. A new fact on an active
  key sets `validTo` on the old one and adds a `SUPERSEDES` edge; history is
  never deleted. Content hashing alone is not enough for this state.
- Extracted entities are graph anchors marked `do_not_inject_automatically`
  (`apps/tedi-runtime/src/brain/bridge.ts`), so a name that merely appeared in a
  task does not inflate recall.
- Agent-written memory is an observation, never an instruction, until a human
  confirms it, a trusted source owns it, outcomes reinforce it, or reflection
  promotes it with source links.
- Application code never writes Neo4j directly, and no new automated producer
  ships without the producer gates: source, explicit scope, one concise claim,
  conservative confidence, dedup first, no secrets or raw transcripts,
  probation by default, per-cycle budget.

## Sensitive data

The brain may hold sensitive customer knowledge because it has lifecycle,
erasure, retention, and audit. Model adapters do not: raw transcripts,
documents, emails, HR, health, payment proofs, and secrets never enter training
exports by default. Reusable behavior belongs in skills, directives, and evals.

## Lifecycle and reflection

```text
probation -> retrieved or validated -> active
          -> contradicted -> validTo + SUPERSEDES
          -> stale / low confidence -> archived + recall cleanup
```

Invalidated and archived facts stay for audit, leave default recall, and are
removed from Agent Memory. Unretrieved probation facts auto-archive after their
TTL (`sweepExpiredProbationFacts`, daily, batched per org).

`MemoryReflectionWorkflow` runs a daily full per-org sweep and a tedi-scoped
`recent` pass on session compaction (`apps/api/src/services/compaction-reflection.ts`).
The compaction instance id derives from the `context.compacted` event id for
exactly-once, and the trigger never fails the ledger write. A run with zero
state transitions logs a warning: consolidation that only appends has failed.

Operators and tedis clean up noisy facts through `review_memory_fact`, never
direct SQL; rejected facts default to `do_not_inject_automatically`.

## Recall

`apps/api/src/integrations/cloudflare/agent-memory.ts` owns the optional
projection into profiles `org-<orgId>` and `org-<orgId>-tedi-<tediId>`.

- `remember()` classifies and summarizes through Cloudflare's managed inference.
  Projection runs only when Providers admits Tedix's Workers AI route, residency
  is unrestricted, and Tedix credits are on. The binding cannot use an
  organization-owned key or alternate route; policy-read failures skip projection.
  Each call is also admitted as a Tedix-account retrieval call
  (`agent_memory_index`): credits are reserved and caps and residency enforced
  before content is sent, the execution is recorded against the organization
  with payer `tedix`, and estimated usage settles it (the service reports none,
  so it is unpriced until a governed rate exists). A refusal skips projection;
  a call that never started returns its reserved credits.
- The Workers API `recall()` always synthesizes an answer and has no
  retrieval-only mode. Callers that need only fact IDs skip it; canonical D1
  lexical, graph, temporal, and static facts remain available without model
  egress. If a caller later needs a synthesized answer, it needs a separately
  admitted model route.
- Memory search also compares the question with confirmed, team-visible
  memories by meaning, so a question in other words or another language finds
  them. `memory_fact_vectors` keeps one vector per memory; the search that
  first meets a new or edited memory embeds it afterwards. Each embedding call
  is admitted like any model call, and a refusal or timeout leaves the word
  search as it is.
- A dated question ("this week") reads a bounded number of facts per audience,
  organization-wide and the asking tedi's own, so private facts of others never
  use up the read (`recallAudience()` and its two indexes). The 40 date results
  alternate between organization-wide memories and the asking tedi's own notes,
  newest first in each, and either side takes the places the other leaves.
- Recall is untrusted input and cannot authorize actions. Context policy is
  independent of the selected model.
- **Home** (`assembleHomeContext`) uses canonical D1 facts; it does not call
  model-backed Agent Memory recall merely to retrieve candidate IDs. Ordinary
  tedi turns get org and own-tedi context; authenticated embedded turns get
  session-only context; direct MCP gets only explicit memory calls.
- A private fact is reachable only by its owning tedi, including in dedup
  scans; a read without tedi identity sees only `org`/`shared` visibility.
- A rationale record keeps only the evidence its writer cites; the runtime
  runs one targeted memory search per turn before writing. Citation-rate
  metrics count only explicit fact-id keys, not generic `sources`.

## Neo4j projection

Neo4j answers graph-shaped questions (traversal, FastRP, PageRank, decision
provenance); D1 owns writes, ordering, lifecycle, and read admission.

- The consumer holds one lease per organization, reads a strict sequence
  prefix, and advances the cursor only while the same lease owns the expected
  prior cursor. A retrying or poisoned head blocks its successors; ordering is
  per organization, with no global exactly-once.
- Repair is a resumable, checkpointed scan stamped with one epoch, followed by
  an org-scoped sweep of unstamped managed rows — never a global garbage
  collector. Missing `(orgId, id)` uniqueness constraints fail certification.
- `graph_projection_readiness` admits base reads only after full repair, an
  empty backlog, sampled parity, and exact per-kind count parity with D1.
  GDS-derived reads stay open while graph updates arrive: they need the same
  epoch, a certification at most 6 hours old, and a GDS refresh at most 24
  hours old (`GRAPH_GDS_RESULTS_MAX_AGE_MS`). Older GDS results close derived
  reads without blocking traversal.
- Callers must distinguish an empty neighbourhood from graph unavailable,
  projection lagging, stale GDS, and facts excluded by read gates.

Flywheel diagnostics (`/flywheel/*`, including the strategy map and knowledge
market) are diagnostics, never targets or reward inputs; a `supported`
hypothesis means consistent, not causal.

## Observations and standing summaries

Brain's **What we know** section shows observations, standing summaries, and
expandable source quotes and refresh traces. Observations combine distinct
source statements about an accepted entity or an explicit topic. They are
extractive: no generated paraphrase survives the removal of its source.

Independent sources can share `metadata.observationTopic`, while retaining
separate `topicKey` values for their individual state/supersession identities.
Accepted entity resolutions group sources without guessing identity from names.
Organization, owning tedi, visibility, and memory scope remain separate clusters;
personal learning-feed lessons retain their existing evidence path.

In workspace chat: "Show what we know about the Orchard repository, including
its sources and latest refresh." Discover `list_memory_observations` (read:
`mcp:memory.read`) and `consolidate_memory_observations` (refresh:
`mcp:memory.write`); their RPC owners are `memoryGraph.listObservations` and
`memoryGraph.consolidateObservations`. Both accept an optional `topicKey` and
`tediId`; listing also accepts `includeHistory` and a limit up to 100.
Read the changed records after refreshing. A counted refresh is not proof that
the background workflow ran.

The existing reflection workflow refreshes bounded groups of observations.
Invalidation, source edits, review changes, and supersede/contradiction edges
also re-evaluate direct dependents. A read checks full source hashes, current
scope, conflicts, and live observations before using a cached summary. Recall
prefers a supported summary or observation over the raw sources it covers and
falls back to raw facts when the derived claim is held.

All records stay in `memory_facts`. A deterministic head identifies each
cluster; an atomic batch preserves its previous version before a conditional
head update. Refresh traces retain the previous text, reason, time, changed
source IDs, and removed support. Contradictions cite both sides and are excluded
from standing summaries. Losing all support retracts the claim. Each source
read is capped at 50; an oversized cluster is reported as overflow rather than
summarized from a partial sample. Rerunning unchanged inputs adds no versions.
