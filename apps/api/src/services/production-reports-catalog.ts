/** Reviewed report metadata: what each report reads, its scope, and its limits. */
import type { ProductionReportId } from "@tedix/api-contract/schemas/production-reports";

interface ProductionReportDefinition {
	title: string;
	description: string;
	scope: "organization" | "platform";
	source: "core_store" | "tedi_runtime" | "cloudflare_api";
	timeLimitMs: number;
	pages: boolean;
	/** Changes production data; needs a write grant (see write-grants). */
	writes?: boolean;
	/** Reads statements written for Postgres only. */
	postgresOnly?: boolean;
}

export const PRODUCTION_REPORTS: Readonly<
	Record<ProductionReportId, ProductionReportDefinition>
> = Object.freeze({
	retention_backlog: {
		title: "Retention backlog per table",
		description:
			"For every retention-engine table: the policy keep window, an estimate of stored rows and of rows older than the window, and the oldest stored day. Uses indexed probes and planner statistics; never counts or scans a table.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 20_000,
		pages: false,
	},
	cutover_runtime_schedules: {
		title: "Schedules each live tedi holds now",
		description:
			"For Work f015950a: per live tedi, the name, cron expression and next run of every schedule its runtime holds today, so a schedule that stopped can be told apart from one that was removed. Never returns a schedule's message. Pages by tedi.",
		scope: "platform",
		source: "tedi_runtime",
		timeLimitMs: 10_000,
		pages: true,
	},
	open_run_records: {
		title: "Agent run records that are still open",
		description:
			"For Work 2e3efe11: in every organization, the open run records, counted per organization and status, and for each one whether stored records prove its run ended or why they do not. Reads only; returns ids, statuses, kinds and times. Pages by record.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 9_000,
		pages: true,
		postgresOnly: true,
	},
	run_result_and_export_billing_matches: {
		title: "Billing figure matches in run results and declared app exports",
		description:
			"Counts stored run results and declared exports of completed app executions whose text the shared run reader would change. Counts each export declaration per execution. Returns only counts by storage location, including unreadable and non-text exports. Follow each cursor and sum the page counts.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 8_000,
		pages: true,
		postgresOnly: true,
	},
	close_ended_run_records: {
		title: "Close run records whose run ended (writes)",
		description:
			"Writes. Closes each open run record, in every organization, whose run is proven ended by a terminal event, a finished run record or its reserved outcome; runs without that proof stay open and are listed. Starts nothing and changes no charge. Returns open counts per organization before and after. Pages by record; follow each cursor.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 9_000,
		pages: true,
		postgresOnly: true,
		writes: true,
	},
	legacy_guest_reminder_targets: {
		title: "Legacy guest reminder targets",
		description:
			"Across live tedis, counts scheduled chat reminders and those still addressed only by the older hashed caller-and-chat target (no guestReminder owner). Reads each tedi's schedule list; pages by tedi.",
		scope: "platform",
		source: "tedi_runtime",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 10_000,
		pages: true,
	},
	legacy_tedi_runtime_shapes: {
		title: "Older stored shapes in tedi runtimes",
		description:
			"Across live tedis, totals of stored shapes that older runtime code wrote: chat reminders without a guestReminder owner, facet custody rows that are not path-v2, ledger outbox entries without a class, daily-log entries still in Agent state, a pending daily push without keys or over one batch, and admission or session-entry tables created before their migration chain. Reads each tedi's runtime object; returns counts only; pages by tedi.",
		scope: "platform",
		source: "tedi_runtime",
		timeLimitMs: 10_000,
		pages: true,
	},
	session_entries_upgrade: {
		title: "Upgrade older tedi session tables (writes)",
		description:
			"Writes. Across tedis that are not retired, including paused and inactive ones, moves each session table created before its migration chain onto the chain without waking the agent (approval f6aeee6d). Each store's rows are compared before and after in one transaction that rolls back on any difference. Returns counts only; pages by tedi.",
		scope: "platform",
		source: "tedi_runtime",
		timeLimitMs: 10_000,
		pages: true,
		writes: true,
	},
	migrate_nonlive_session_stores: {
		title: "Migrate older retired and unmatched session tables (writes)",
		description:
			"Checks approved inventory, table and entry counts before migrating older tables. Verifies original row contents within each transaction and reads each upgraded table again. Returns counts only.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 12000,
		pages: false,
		writes: true,
	},
	inspect_nonlive_session_stores: {
		title: "Inspect retired and unmatched session stores (may write)",
		description:
			"Opening these stores may apply automatic SDK migrations. Checks the approved inventory counts before opening any store. Excludes live and former names. Returns counts only.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 12000,
		pages: false,
		writes: true,
	},
	tedi_session_store_census: {
		title: "Every stored tedi object, reconciled",
		description:
			"Reads only. Lists every stored object in the tedi runtime namespace and puts each in one group: a live tedi's store, a retired tedi's store, a store under a name a tedi used before a rebind, rename or purge, or unmatched. The four groups add up to storedObjects. Opens only live tedis' stores, paused and inactive included, and counts their session tables: none, on the migration chain, or older. Counts missing runtime profiles across all tedis and checks live stores for older reminders, facet identities, outbox records, daily logs and admission tables. An incomplete set of store checks makes the report incomplete. Also counts live tedis whose store name another tedi, live or retired, has now (liveTedisSharingStoreName) or has or had as a store name or slug (liveTedisOnUsedStoreName), and whether the owner saved in each live store is that tedi and organization. A live tedi without a store is also counted in liveTedisNeverUsedWithoutStore when the core store proves it was never used; the migration refuses to run while any other live tedi has no store. Retired, former and unmatched stores are never opened. Counts only.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 12_000,
		pages: false,
	},
	workspace_store_legacy_shapes: {
		title: "Workspace store schema versions",
		description:
			"Across every workspace store with stored data: how many were read or unavailable, and how many are below the Worker's schema version. Of the chats that lost a billing figure: names replaced now, each with its original kept in the store, names put back, and names left alone that hold a share. Opening a store applies its pending schema steps, so the first full run migrates every store it reads. Returns counts only; pages by store.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 10_000,
		pages: true,
	},
	output_body_shapes: {
		title: "Stored file bodies per shape",
		description:
			"Reads only. For Work 828f24dc: reads the stored body of every revision of every file in the output index, across organizations, and counts them per kind and shape: current, or one of the old shapes the read-time migration still converts (sheets in row blocks or inline, bodies without a workbook, rich text, blocks or deck). `flat_copy_differs` counts inline sheets whose flat copy shows other cells than their workbook, and those cells: formulas, the same text in another type, and values only one copy holds. Each such sheet is listed by file id and revision with the digest of its stored body. Also counts revisions the index lacks or points elsewhere for, and lists revisions that could not be read by id. Returns counts; pages by revision; follow each cursor and sum the pages.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 10_000,
		pages: true,
		postgresOnly: true,
	},
	rewrite_output_bodies: {
		title: "Store old file bodies in the current shape (writes)",
		description:
			"Writes. For Work 828f24dc: goes over the same revisions as output_body_shapes and stores each old body again in the current shape. A sheet is read back and compared before its revision points at the new body; a difference leaves the revision as it was and lists it. Creates no revision, sends no notice and deletes no stored body; each change is logged with the previous digest. Also points index rows at the body their workspace stores. Safe to repeat. Returns counts; pages by revision; follow each cursor.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 9_000,
		pages: true,
		postgresOnly: true,
		writes: true,
	},
	durable_object_inventory: {
		title: "Durable Object inventory",
		description:
			"Per Durable Object namespace in the installation's Cloudflare account: its Worker and class, the number of objects and how many hold stored data. Never returns object ids. Pages by namespace.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 10_000,
		pages: true,
	},
	agent_scorecard_query_plan: {
		title: "Agent scorecard query plans",
		description:
			"EXPLAIN (Postgres) or EXPLAIN QUERY PLAN (D1) of the scorecard's 30-day Attempt read, 24-hour Attempt read and session read, for the caller's organization. Plans the statements without running them.",
		scope: "organization",
		source: "core_store",
		timeLimitMs: 15_000,
		pages: false,
	},
	page_read_plans: {
		title: "Page read plans",
		description:
			"EXPLAIN ANALYZE of each statement behind the Work page and of the 7-day Usage page's reads over runs and their saved costs, and of the 30-day routing outcome summary, for the caller's organization. Runs the reads once and returns row counts, timings and buffers, never their rows.",
		scope: "organization",
		source: "core_store",
		timeLimitMs: 15_000,
		pages: false,
	},
	usage_page_timings: {
		title: "Usage page timings",
		description:
			"Builds the caller's organization's 7-day Usage page up to ten times, one after another, and returns how long each took: the whole read, when each part was ready in milliseconds, and which parts were cut off. Returns timings only, never a figure. Stops early near its time limit; run it again for more.",
		scope: "organization",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: false,
	},
	legacy_app_metadata_shapes: {
		title: "Legacy app metadata shapes",
		description:
			"Across every app: how many have aggregate entries without appId, are catalog base apps without a boolean autoSync, or hold a connectionLabel (OpenAPI apps, all apps, and apps with a labelled aggregate entry). One counting read.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 20_000,
		pages: false,
	},
	legacy_skill_run_fallbacks: {
		title: "Legacy skill run fallbacks",
		description:
			"Across the installation: skill runs missing their skill revision (and how many of those are their skill's latest run); open skill-workflow submissions without a workflow epoch; and the tedi cron ledger's total and last-24-hour rows. One counting read per table.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
	},
	unreserved_token_calls: {
		title: "Token calls without a wallet hold",
		description:
			"Successful non-tenant token calls ingested since 2026-11-23 without a reservation or wallet hold, split into calls declared free and unexplained calls. Declared free: the admission settled externally (the organization pays the provider) or with billing disabled; the organization's own key or account paid (runner Attempts, provider tests, speech, skills, document conversion, the Bedrock meter); a document conversion Cloudflare does not charge; or a Vertex call on Tedix's credential recorded as usage evidence; or a native live-voice Gateway row with no matched execution, metered by its provider unit as evidence. Unexplained: no execution record, a missing execution record, or a managed execution whose call lost its hold. Returns totals, up to 120 groups by source, session type, provider and admission, and up to 60 organizations with the most unexplained calls.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
	},
	legacy_display_states: {
		title: "Stored rows still in a legacy display shape",
		description:
			"Across the installation, counts rows that only an old display path still handles: delegation results with the pre-2026-10-27 'Delegated tedi …' text, session-question subjects with Markdown markers, skill runs without revision evidence, artifacts without an access classification, legacy_estimate cost rows and skills with no lifecycle state. One count per state; never returns stored text.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
	},
	work_item_legacy_shapes: {
		title: "Legacy Work shapes still stored",
		description:
			"Counts of each stored Work shape that only an old writer produced and a compatibility reader still handles: retired acceptance contract claims, metadata.executor, capability blocks without a capability, unclassified Work, null Attempt expiries, legacy lane holds, undated deferrals, retired run questions, legacy evidence claim keys, uncontracted delegated children, old recurring Work priorities, and retired keys in stored blueprint revisions. Counts only; each row names the inventory ids it unblocks.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
	},
	legacy_settings_policy_preflight: {
		title: "Payment policies by network",
		description:
			"Count payment policies and their configured spending limits by network, marking networks stored under an old short name. Uses a replica when available and skips counts above the query cost limit. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	legacy_column_fix_preflight: {
		title: "Rows waiting for an approved data fix",
		description:
			"For Work f77380ae, 01bc41ce and 8e283d0e: non-UUID user ids, CMS custom domains without a claim, and Work acceptance contracts by stored JSON type. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound; rows name the earlier figure to compare with. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	legacy_identity_preflight: {
		title: "Legacy identity scopes and bindings before their clean-up",
		description:
			"For Work 07aeeb7a: apps whose mcpConfig.toolScopes hold a bare mcp:<area> scope; tedi access keys last replaced before 26 October 2026; members and viewers whose saved permissions hold settings:manage without every os permission; principals per binding and status without a scope ceiling; and, for Work ad1b8d1d, active members who sign in only through the stored Descope subject. For Work 6d9a2fac: every organization membership by canonical user, provider subject and backfill outcome, and every inviter by shape. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound; rows name the earlier figure to compare with where the Work gives one. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	legacy_memory_preflight: {
		title: "Test memory rows before their clean-up",
		description:
			"For Work 964409bb: memory facts matching the orchard proof browse filter, split archived, suffixed, by key and creation date, with their entity mentions; and duplicate muscle-memory (tedi, name) groups. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound; rows name the earlier figure to compare with where the Work gives one. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	legacy_cms_docs_preflight: {
		title: "Older CMS bundles and docs builds before their clean-up",
		description:
			"For Work 0c96c33e: theme bundles without a source revision, active and by whether their site still exists; active bundles deployed before the retired stylesheet link was removed; sites on the marketing starter whose active bundle still names the retired starter's layout; and active docs builds made before builds recorded their entry path. Dates give an upper bound: the bundle and manifest files are not read. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound; rows name the earlier figure to compare with. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	machine_history_preflight: {
		title: "Shared-only computer calls and inline leases",
		description:
			"Reads all shared call IDs, including older dates people can still list. Counts calls that finished over 30 days ago, which the organization's store does not keep, other IDs missing from that store, and leases without a payload revision. Returns counts only. Refuses more than 10,000 calls. Does not run store cleanup.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	organization_store_counts: {
		title: "Work rows per organization in the core store",
		description:
			"For Work 46aea6d5: per organization, the rows in work_items, work_attempts (and active), work_interactions (coordination and open), responses, deliveries, approval decisions, agent sessions (and active), machine_tool_calls (and open) and workstation_leases, including leases whose details live only in the organization's own store. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	graph_only_memory: {
		title: "Memory found only in the graph",
		description:
			"For organizations with facts and no baseline repair, compare the graph with Postgres. Return only organization IDs and counts of facts, decisions and directed fact links found only in the graph. No memory text or repairs.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25000,
		pages: false,
		postgresOnly: true,
	},
	graph_repair_state: {
		title: "Memory graph repair state per organization",
		description:
			"For Work 0776942c: how many organizations have a finished, unfinished or no baseline repair of their memory graph; per organization, its fact count, readiness, repair phase, last certification and waiting updates; and graph maintenance runs per organization and status. Reads the core store replica when the installation has one. Each statement is planned with EXPLAIN first and runs only under a fixed planner-cost bound. Returns organization ids, states, counts and times.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	organization_store_census: {
		title: "Rows inside the organizations' own Work stores",
		description:
			"For Work 1a1807c8: opens every organization store that already holds data and returns, per table, how many stores have it and its total rows. Also counts what only a store knows: sessions it holds as ended or revoked that Postgres still has open, and coordination replies waiting in it that Postgres does not have. Never creates a store. Counts only.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 12_000,
		pages: false,
	},
	delete_work_copies: {
		title: "Delete the unused second copies of Work data (writes)",
		description:
			"For Work 1a1807c8, in two calls. The first saves every shared computer call and each organization store's recovery point to private storage and deletes nothing. The second counts both sides again and drops the copied tables inside the organization stores. Deletes nothing when a count differs from the approved one or the backup, a store cannot be read, or a recent call is missing from its store. The shared table itself is left to its migration. Returns counts and the backup's digest.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 9_000,
		pages: false,
		postgresOnly: true,
		writes: true,
	},
	billing_figure_stores: {
		title: "Saved rows that name a billing figure tool",
		description:
			"For Works 053c8403 and bb615848: background counts for the core store, log databases and archives, organization and workspace stores, agent and app stores, cloud computers, live document rooms, Home, saved chats, files and the knowledge graph. In each store, `rows` name a billing read and `quoting` contain its answer. Model logs report `candidateRows` when their exact quote count was not measured. `finishedAt` means the scan reached the end of its listings. Skipped, unreadable or unresolved records still make the report incomplete. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	billing_figures_withheld: {
		title: "Saved billing figures withheld and left",
		description:
			"For Work 053c8403: counts of original rows retained during clean-up, then counts of matches and unreadable records from the closing check (`left`), and each store's kept originals compared one by one with the rows readers see: how many rows were deleted since (`gone`), still show the original (`unchanged`), could not be restored (`broken`), or lost figures without an original (`missing`). The check can report nonzero counts while clean-up is still open. `complete` requires a finished check with all counts zero. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	gateway_tool_calls: {
		title: "Tool calls per tool name",
		description:
			"For every complete UTC day since the gateway began counting tool calls (at most 60): the day's counted calls, and the calls Analytics Engine recorded on its own path, so a gap in either shows. Then one entry per tool name, without its mount prefix: counted calls, days used, and Analytics Engine calls made directly and through Code Mode. Names outside the API contract are returned as a digest. A name missing from the list was not called; join the tool inventory to find those. A day that could not be read is null and makes the report incomplete.",
		scope: "platform",
		source: "cloudflare_api",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 12_000,
		pages: false,
	},
	stored_tool_references: {
		title: "Tedix tools named in saved definitions",
		description:
			"Per table of saved definitions (skills and their workflows and schedules, event subscriptions, app and gateway settings, tool policies, tedi settings and prompts, role templates, profiles, approval and payment rules, app consents, workspace apps and blueprints): how many rows were read, and how many might refer to each Tedix tool. Matches general, Home, and tedi tool names and stored tool row IDs. Review the matches before renaming a tool, since names can also occur in prose or refer to another provider. Returns only Tedix tool names and counts. A table that could not be read is marked. Pages by table.",
		scope: "platform",
		source: "core_store",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 12_000,
		pages: true,
		postgresOnly: true,
	},
	cutover_loss_accounting: {
		title: "Records lost in the 6 November 2026 database move",
		description:
			"For Work f015950a: per organization, that day's usage charges with a digest to compare with the frozen copy and how many lack a cost row, run ids named by other records without a run record, comments and attempts without a history line, runs still open from that day, and the schedules that ran before the move and no longer do. Returns ids, schedule names, counts and times; never a record's content. Pages by row.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: true,
		postgresOnly: true,
	},
	leftover_table_preflight: {
		title: "What the leftover table drop would remove",
		description:
			"For Work 6f22e035: whether items, jobs, app_templates and the citation checkpoint still exist, and their row counts; jobs by type and status; checkpoint markers and missing memory citation links per organization; whether the citation index is valid; and widget events, in total and with an item id, in the core store and each logs database, sealed ones included. Reads the core store replica when the installation has one. Each Postgres count is planned with EXPLAIN first and runs only under a fixed planner-cost bound. Counts only.",
		scope: "platform",
		source: "core_store",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	duplicate_indexes: {
		title: "Indexes that repeat another index",
		description:
			"Each core store index that matches another index of the same table exactly (columns, order, operator classes, collations, expressions and condition) and is neither unique nor behind a constraint: both definitions, their sizes, how often each was used on the primary and on the replica, and the table's row changes since the counters started. Reads the database catalog and counters only, never a table's rows.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	conversation_origin_preflight: {
		title: "What the conversation origin backfill would write",
		description:
			"For Work cb93bc79: the first page counts every conversation row without an origin, by deleted, with messages and Home channel. Every page reads the opening turns of the next live rows with messages and counts them by what those turns prove: proven_human, proven_agent, no_opening_turn, several_turns, unproven_author or unreadable. Sum the pages. Counts only.",
		scope: "platform",
		source: "core_store",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 12_000,
		pages: true,
		postgresOnly: true,
	},
	output_access_envelope_preflight: {
		title: "Output revisions with a run and no access envelope",
		description:
			"For Work 446c914a: every indexed Output revision that names a producing run and stores no access envelope, counted per organization and workspace by what a backfill would write: no_sources (readable like any file in the workspace), with_sources (readers need those sources), unknown_run (stays null and closed) or missing_revision. Reads only; returns ids and counts.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 10_000,
		pages: false,
	},
	backfill_output_access_envelopes: {
		title: "Fill Output access envelopes from their runs (writes)",
		description:
			"Writes. For Work 446c914a: stores each run-derived access envelope in the workspace store and the output index, only where the stored value is null. Unknown runs stay null. Refuses before writing when more revisions would be filled than the write grant approves. Returns the same counts as output_access_envelope_preflight, before writing, and the count left after.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 10_000,
		pages: false,
		writes: true,
	},
});
