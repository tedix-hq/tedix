---
summary: "Which core Postgres tables may move to another store, where they go, and what each move still needs"
read_when:
  - Deciding whether a shared table may move off core Postgres
  - Planning a tenant, workspace, event or R2 move
title: "Data planes: where shared tables belong"
---

# Data planes: where shared tables belong

A shared table stays in core Postgres unless this page names another
destination for it. The tables are in `packages/db/src/schema-pg/tables/`; to
find a table's readers, writers and batch partners, search for its export under
`packages/db/src/queries/`. A `db.batch()` is one Postgres transaction, so a
table written in a batch with others cannot move alone: it needs an outbox or
moves with them.

Row counts and bytes need an authorized read of the database's table sizes;
keep those numbers in ops. Each move measures its own tables before its pilot.

## Rules for a move

1. Shared coordination stays atomic. Work, approvals, billing, identity and
   tool state that are written in one batch stay in core Postgres.
2. A move needs a parity report per organization, a pilot behind a
   per-organization route, a restore drill and Database-owner acceptance
   before the shared copy is retired.
3. Tenant, workspace and log stores are preserved; nothing is replayed
   blindly and nothing is dropped without specific approval.

Deployed code is not a data move, and a completed Work Item is not a receipt
for any of the four conditions in rule 2.

## Status

No parity report, pilot, restore drill or acceptance is recorded for the moves
below, and no table on this page has been retired under them.

| Family              | What the code has                                               | Still needed                                                                     |
| ------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Event ledgers       | Copy, parity and restore for nine tables                        | Pilot on one organization, confirmed keep floors, merged readers, then rule 2    |
| Large bodies        | R2 copy, parity and restore for three tables                    | Turning a pilot on, then rule 2 before core bodies are retired                   |
| Owner stores        | Schema and routing in the owner stores; the shared copy is kept | Rule 2                                                                           |
| Tedi memory records | Nothing yet for the four tables below                           | Copy and routing, then rule 2                                                    |
| Workspace families  | No copy or move operation                                       | Everything in rule 2, after the readers below are resolved                       |
| Analytics           | Nothing; all seven tables stay in core                          | Database-owner acceptance of keeping them; a keep window for `runner_throughput` |

## Tables with another destination

### Logs store

Append-only ledgers move through the retention job after their floor:
`D1_RETENTION_TABLES` in `packages/db/src/queries/d1-retention-tables.ts` lists
them. See [D1 log storage](d1-log-storage.md).

### Owner stores

The TenantStore or memory owner store holds these schemas and owner routing is
on main. The shared table is the restore source until rule 2 is met.

- Memory: `graph_projection_outbox`, `memory_domains`, `memory_edges`,
  `memory_edge_org_counts`, `memory_entities`, `memory_entity_aliases`,
  `memory_entity_mentions`, `memory_entity_resolutions`,
  `memory_entity_resolution_decisions`, `memory_entity_resolution_heads`,
  `memory_facts`, `memory_fact_citations`, `memory_fact_org_counts`,
  `tedi_curiosity_queue`, `tedi_expertise`, `tedi_memory_documents`,
  `tedi_optimization_signals`.
- Workspaces: `os_workspaces`, `os_workspace_resources`.

Next for the memory owner store: `knowledge_entries`, `rationale_org_counts`,
`tedi_muscle_memory`, `tedi_rationale_records`. The last one is written in one
batch with `skill_entries`, which stays in core.

### Workspace TenantStore

These are keyed by organization and workspace and mostly read inside one
workspace. Families written in one batch move together:

- Gadgets: `os_gadgets`, `os_gadget_code`, `os_gadget_revisions`,
  `os_collaboration_proposals`. They share batches with `os_blueprints`,
  `os_blueprint_revisions` and `os_gadget_code_blobs`.
- Gadget state: `os_gadget_state`, `os_gadget_state_mutations`.
- File versions an app keeps: `os_gadget_output_pins`.
- Workspace feed: `workspace_activity`, `workspace_feed_cursors`,
  `workspace_output_index`.
- Alone: `kernel_conversations`, `os_gadget_executions`,
  `os_workspace_events`, `workspace_feed_ledger`.

Three more have readers outside one workspace, so they are not clean
candidates yet: `provider_event_subscriptions` (platform due scan
`dueProviderEventSubscriptions`, connection-wide disable, nullable
`workspace_id`), `calendar_coordinator_configurations` (organization-wide
`getCalendarCoordinatorForSubscription`; plans, mirrors and mutations are
fenced on the configuration row in one statement) and
`personal_resource_delegations` (owner-wide and tedi-and-skill-wide reads in
connection access and the skill scheduler).

### Event store

The nine ledgers, their proposed floors and the pilot steps are in
[Event ledger pilot](d1-log-storage.md#event-ledger-pilot). Two similar tables
stay in core: `audit_metadata_refs` is a dictionary that core audit rows keep
referencing, and `mcp_inbound_client_attempts` is upsert state bounded by
client count, not history.

### R2 bodies

Core keeps ids, hash and the R2 key; the body goes to R2.
`agent_session_events` bodies are already there. `trace_bundles`,
`harness_subject_trace_bundles` and `os_gadget_code_blobs` use the platform
operation `harness.moveTraceBundleBodies` with `table` set to the table name:

- `archive` pages one pilot organization in id order and copies terminal
  bodies. `parity` returns row counts, mismatched and missing ids and running
  digests of both sides. `restore` drops the R2 index so reads use core again.
- For the two trace tables, reads use R2 only for the organization named in
  the API Worker's `TRACE_BUNDLE_R2_PILOT` variable. `recordTraceBundle`
  writes the core row first and leaves core authoritative if archiving fails.
  New `harness_subject_trace_bundles` rows are copied by the next `archive`
  page, not at write time; a later write that changes the body clears the
  index. A conversation purge also deletes its copies.
- `os_gadget_code_blobs` rows are keyed by the SHA-256 of their files, so they
  need no index. For the organization in `GADGET_CODE_R2_PILOT`,
  `loadAppRuntimeRevision` and `gadgets.getCode` serve the R2 copy only after
  checking it against that hash. Workspace and tedi-runtime readers still read
  core. When the core files are retired, the R2 copy must be written and
  verified before the row is cleared.

Removing the variable is the rollback for either pilot.

### Analytics: stay in core

These look derived, but moving them would lose data or slow a request:

- `routing_outcome_snapshots` is a cache on the path of every routing choice
  (`readRoutingOutcomes`) and rebuilds from `work_attempt_outcomes`.
- `runner_throughput` comes from runner counters the server stores nowhere
  else.
- `tedi_growth_snapshots` holds one weekly row per tedi; earlier weeks cannot
  be recomputed.
- `graph_retrieval_benchmark_suites` and `_cases` are written by people, and
  `_runs` and `_results` are measurements. `graph_retrieval_graduation_evaluations`
  has foreign keys to suites and runs.
