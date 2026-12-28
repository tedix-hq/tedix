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
	legacy_tedi_runtime_shapes: {
		title: "Older stored shapes in tedi runtimes",
		description:
			"Across live tedis, totals of stored shapes that older runtime code wrote: chat reminders without a guestReminder owner, facet custody rows that are not path-v2, ledger outbox entries without a class, daily-log entries still in Agent state, a pending daily push without keys or over one batch, and admission or session-entry tables created before their migration chain. Reads each tedi's runtime object; returns counts only; pages by tedi.",
		scope: "platform",
		source: "tedi_runtime",
		timeLimitMs: 10_000,
		pages: true,
	},
	tedi_session_store_census: {
		title: "Every stored tedi object, reconciled",
		description:
			"Reads only. Lists every stored object in the tedi runtime namespace and puts each in one group: a live tedi's store, a retired tedi's store, a store under a name a tedi used before a rebind, rename or purge, or unmatched. The four groups add up to storedObjects. Opens only live tedis' stores, paused and inactive included, and counts their session tables: none, on the migration chain, or older. Counts missing runtime profiles across all tedis and checks live stores for older reminders, facet identities, outbox records, daily logs and admission tables. An incomplete set of store checks makes the report incomplete. Also counts live tedis whose store name another tedi, live or retired, has now (liveTedisSharingStoreName) or has or had as a store name or slug (liveTedisOnUsedStoreName), and whether the owner saved in each live store is that tedi and organization. A live tedi without a store is also counted in liveTedisNeverUsedWithoutStore when the core store proves it was never used. Retired, former and unmatched stores are never opened. Counts only.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 12_000,
		pages: false,
	},
	tedi_workspace_store_census: {
		title: "What each tedi's workspace-chat store holds",
		description:
			"Reads only. The workspace service opens a tedi under its EU jurisdiction, which is a second store for the same tedi. For each live tedi that has one, returns a row for it: pending reminders, other schedules, learned notes, open handoffs and approvals, tool-call replay records, the row count of every table and the number of stored keys by their first segment. The summary row counts retired and former names' workspace stores, which are never opened. A store that cannot be read makes the report incomplete. Counts only; pages by tedi.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 14_000,
		pages: true,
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
	unreadable_saved_turns: {
		title: "Chats whose saved turn cannot be read",
		description:
			"For Work 695bf22b: across every workspace store, the chats with a turn since 24 Dec 2026, how many of them hold a saved turn, how many of those no longer parse, and how many of these still show as running. A chat that did not answer counts as unavailable and makes the report incomplete. Read-only; returns counts only; pages by store and chat.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 12_000,
		pages: true,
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
	unreserved_token_calls: {
		title: "Token calls without a wallet hold",
		description:
			"Successful non-tenant token calls ingested since 2026-11-23 without a reservation or wallet hold, split into calls declared free and unexplained calls. Declared free: the admission settled externally (the organization pays the provider) or with billing disabled; the organization's own key or account paid (runner Attempts, provider tests, speech, skills, document conversion, the Bedrock meter); a document conversion Cloudflare does not charge; or a Vertex call on Tedix's credential recorded as usage evidence; or a native live-voice Gateway row with no matched execution, metered by its provider unit as evidence. Unexplained: no execution record, a missing execution record, or a managed execution whose call lost its hold. Returns totals, up to 120 groups by source, session type, provider and admission, and up to 60 organizations with the most unexplained calls.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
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
	api_branch_preflight: {
		title: "Stored rows older API code still handles",
		description:
			"For Work 1c63ae3f: how many stored rows can still reach each older-data branch in the API, such as an old priority, artifact bucket name, skill layout, delivery label or failure wording, with the newest date where it helps. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound. Counts only.",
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
			"Each core store index that matches another index of the same table exactly (columns, order, operator classes, collations, expressions and condition) and is neither unique nor behind a constraint: both definitions, their sizes, how often each was used on the primary and on the replica, and the table's row changes since the counters started. Also lists the three catalog search indexes a pending migration drops and their three replacements: whether each exists and is valid and ready, its size and its use. Reads the database catalog and counters only, never a table's rows.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	provider_execution_transport_constraint: {
		title: "Provider execution transport constraint status",
		description:
			"Reads the Postgres catalog for the provider execution transport constraint. Returns its validation state, database time and replica status. A null validation state means the constraint is absent. Also counts the Azure OpenAI and TypeSafe receipts it applies to, by UTC hour, for the last six hours.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	provider_execution_transport_preflight: {
		title: "Provider execution transport preflight",
		description:
			"Counts existing Azure OpenAI and TypeSafe receipts that fail the proposed Postgres transport constraint. Groups violations by provider, transport kind and API kind and returns the earliest and latest authorization times in each group. A complete report with no groups means zero violations. Reads through the read-only Postgres replica binding and reports database time, replica status and the applied statement timeout.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	repair_catalog_links: {
		title: "Repair the broken catalog links (writes)",
		description:
			"Writes. For Work 29f5393d, in two calls. The first saves the 116 apps whose catalog link names a missing entry to private storage and changes nothing. The second applies the reviewed repair in one transaction: 30 installs follow their base app, 19 apps move to the entry with the same server address, and 67 apps get one of 28 new hidden entries. Any other count, a changed link or a second repair raises an error and keeps nothing. Returns counts and the backup's digest.",
		scope: "platform",
		source: "core_store",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
		writes: true,
	},
});
