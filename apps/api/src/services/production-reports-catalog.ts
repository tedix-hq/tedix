/** Reviewed report metadata: what each report reads, its scope, and its limits. */
import type { ProductionReportId } from "@tedix/api-contract/schemas/production-reports";

interface ProductionReportDefinition {
	title: string;
	description: string;
	scope: "organization" | "platform";
	source: "core_store" | "cloudflare_api";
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
			"EXPLAIN ANALYZE for the caller's organization: Work and its attention list, 7-day Usage, 30-day routing outcomes, Brain figures and charts, unread counts for the 50 most recently changed workspaces, and the meter usage and charged-credit reads for the current billing account. Returns row counts, timings and buffers, never the query results.",
		scope: "organization",
		source: "core_store",
		timeLimitMs: 25_000,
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
	unapproved_rules_in_graph: {
		title: "Unapproved learned rules the graph holds as current",
		description:
			"For Work a632a09a: per organization, how many pending or superseded learned rules exist, how many of their graph nodes have neither an archived date nor a validity end (private and superseded ones counted separately), and how many have no node. Also names one shared rule of the caller's organization that the graph holds as current. Reads the core store and the graph. Counts and one rule id only, never rule text.",
		scope: "platform",
		source: "core_store",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 10_000,
		pages: false,
	},
	catalog_link_health: {
		title: "Apps linked to the catalog and broken links",
		description:
			"For Work 29f5393d: how many apps link to a catalog entry, how many of those links name a missing entry, how many linked apps were created since 27 Dec 2026 (UTC), and how many disabled catalog entries have no slug. One counting read; counts only.",
		scope: "platform",
		source: "core_store",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 12_000,
		pages: false,
		postgresOnly: true,
	},
	older_home_chats: {
		title: "Older chats kept outside workspaces",
		description:
			"For Work 9c404a58: per organization, how many older Home chats exist, with their messages, archived chats, chats with a run or approval waiting, chats shared with named people, chats without a sharing record, and where they were made (Tedix OS, command line, a followed event, or an agent or script). Leaves out deleted chats and workspace chats. `files` counts the files stored for these chats, sent or not; a count that did not finish is null and makes the report incomplete. Pages by organization. Counts only, never titles or text.",
		scope: "platform",
		source: "core_store",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 12_000,
		pages: true,
		postgresOnly: true,
	},
	gateway_file_reads: {
		title: "Organization gateways and their file read scope",
		description:
			"For Work 89ca18c9: per organization gateway, whether its stored tool scopes allow apps.write, hold the file_reads entry or name apps.read anywhere, and from its tedi sign-in clients how many hold apps.read, with digests of the client IDs and of every other scope so a change can be compared. Reads the core store and Descope; never a secret. Pages by gateway.",
		scope: "platform",
		source: "core_store",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 10_000,
		pages: true,
		postgresOnly: true,
	},
	count_old_live_records: {
		title: "Records left in live document rooms before `copy:`",
		description:
			"In every live document room, the recovery records of the previous editor and the document copies stored before the current layout, and how many of those copies held unsaved edits. Reads keys and version numbers; returns counts only. The cursor `org:<organizationId>` limits it to that organization's files. Pages by room.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 12_000,
		pages: true,
	},
	delete_old_live_records: {
		title: "Delete the records left in live document rooms before `copy:`",
		description:
			"Writes. Deletes the keys `count_old_live_records` counts, in small batches, and nothing else. The first cursor must be `all` or `org:<organizationId>`. A room holding any other key under the old prefixes is left as it is. Pages by room.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 12_000,
		pages: true,
		writes: true,
	},
});
