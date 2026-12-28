import type { DeferredMigration } from "../../../scripts/db/pg-migrations/runner.ts";
import { RolloutError } from "../../../scripts/db/pg-migrations/errors.ts";

export type SchemaRequestOptions =
	| {
			mode: "ordinary";
			allowDeferred?: string[];
			deferredOnly?: string[];
			regularOnly?: true;
	  }
	| { mode: "scoped"; only: string[] };

/**
 * Fail-closed parser for POST /schema bodies. Only a truly empty body selects
 * ordinary apply; malformed JSON, whitespace-only bodies, JSON null, non-object
 * values, unknown keys, or invalid arrays always fail closed with 400.
 */
export function parseSchemaRequestBody(rawBody: string): SchemaRequestOptions {
	if (rawBody.length === 0) return { mode: "ordinary" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		throw new RolloutError(
			'malformed JSON body; expected empty body, {"only": [...]} or {"allowDeferred": [...]}',
			400,
		);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new RolloutError(
			'body must be empty, {"only": [migration name, ...]}, or {"allowDeferred": [migration name, ...]}',
			400,
		);
	}
	const record = parsed as Record<string, unknown>;
	const keys = Object.keys(record);
	const isValidNameList = (value: unknown): value is string[] =>
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(
			(name): name is string =>
				typeof name === "string" && name.length > 0 && name === name.trim(),
		) &&
		new Set(value).size === value.length;

	if (keys.length === 1 && keys[0] === "regularOnly") {
		if (record.regularOnly !== true) {
			throw new RolloutError('"regularOnly" must be true', 400);
		}
		return { mode: "ordinary", regularOnly: true };
	}
	if (keys.length === 1 && keys[0] === "only" && isValidNameList(record.only)) {
		return { mode: "scoped", only: record.only };
	}
	if (
		keys.length === 1 &&
		keys[0] === "allowDeferred" &&
		isValidNameList(record.allowDeferred)
	) {
		return { mode: "ordinary", allowDeferred: record.allowDeferred };
	}
	if (
		keys.length === 1 &&
		keys[0] === "deferredOnly" &&
		isValidNameList(record.deferredOnly)
	) {
		return { mode: "ordinary", deferredOnly: record.deferredOnly };
	}
	throw new RolloutError(
		'body must be empty, {"only": [migration name, ...]}, or {"allowDeferred": [migration name, ...]}',
		400,
	);
}

export const MEMORY_RECALL_VECTOR_MIGRATION =
	"20261129200100_memory-recall-vector";
export const MEMORY_RECALL_VECTOR_DIGEST =
	"f2e28b53a1371f3be48b9d8ba15618b23e65fca07e1929aceda48ee6780afd89";
export const KERNEL_ARCHIVE_PILOT_MIGRATION =
	"20261129212500_kernel-archive-pilot";
export const API_KEY_JSONB_GUARDS_MIGRATION =
	"20261201184209_api-key-jsonb-guards";
export const LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION =
	"20261201190740_learning_interaction_org_summaries";

/**
 * Bundled migrations held out of ordinary empty-body POST /schema until the
 * operator explicitly authorizes them. Prevents pending unrelated drops from
 * running accidentally during a guarded additive rollout.
 */
export const DEFERRED_BUNDLED_MIGRATIONS: Readonly<
	Record<string, DeferredMigration>
> = Object.freeze({
	"20261129062012_work_items_delegation_root_index": Object.freeze({
		name: "20261129062012_work_items_delegation_root_index",
		sha256: "05def5c5413efedef1ce7688e5ad18fc74a02695f9d1be2dabcd4eee0847dbd8",
		reason:
			"Contains pending DROP INDEX statements deferred for separate owner review",
	}),
	"20261129124101_drop_approval_simulation_dependency_tables": Object.freeze({
		name: "20261129124101_drop_approval_simulation_dependency_tables",
		sha256: "a370735c67b8fa6f8909b26cf5aa2ef4b76b54ce0a0901e293c8c1b2ec71493e",
		reason:
			"Drops tables and a column; applied only with explicit owner authorization",
	}),
	"20261130184500_work_review_policy_hand_in": Object.freeze({
		name: "20261130184500_work_review_policy_hand_in",
		sha256: "c00f7e7ed2cd0f8aa9e7a244afdec9187a6176ac0d0f7e47b3ebdc1c6c07cefa",
		reason:
			"Backfills review policy, holds landed unverified Work, inserts review Work and replaces admission guards; owner reviews the live row counts first",
	}),
	"20261130200000_work_review_session_independence": Object.freeze({
		name: "20261130200000_work_review_session_independence",
		sha256: "f4bb1ee015c0e6baa68890bf685a69b216f02ba0abed26253b26b43526085063",
		reason:
			"Replaces both admission guard functions and converts existing Check items to the session rule; apply after 20261130184500_work_review_policy_hand_in with the DB session",
	}),
	"20261130200619_work_review_default_none_backlog": Object.freeze({
		name: "20261130200619_work_review_default_none_backlog",
		sha256: "c58ef52190d6646ed9897ce2f8cbd8b1e99c26e3f2cb7fef10652c905b9f802b",
		reason:
			"Moves medium-risk Work to no separate check and completes the handed-in check backlog; owner reviews the live row counts first",
	}),
	[KERNEL_ARCHIVE_PILOT_MIGRATION]: Object.freeze({
		name: KERNEL_ARCHIVE_PILOT_MIGRATION,
		sha256: "da416637397bdb24a57621e459fbd7d1e0c488bc1689fed95c1d6439b5afae19",
		reason: "Create the isolated archive pilot parent only on owner approval",
	}),
	[API_KEY_JSONB_GUARDS_MIGRATION]: Object.freeze({
		name: API_KEY_JSONB_GUARDS_MIGRATION,
		sha256: "ceb9cf33a98bc3cbdc97f05739371e49c1bafc9dfbc73a3c4c083c21df536cee",
		reason: "Repair API-key metadata spill and validate the CHECK after review",
		commitPerChunk: true,
	}),
	[LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION]: Object.freeze({
		name: LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION,
		sha256: "5c7004c3ee5294e1bf475495bcaed4034389575b4ceb24b2312399627f4802a7",
		reason:
			"Install triggers on the exact learning ledger with separate operator authorization",
	}),
	"20261202094155_restore-task-and-catalog-uniques": Object.freeze({
		name: "20261202094155_restore-task-and-catalog-uniques",
		sha256: "6e56189dcea2451697709eb95811ec2ed39bc67fdfae500fd4c1e52f78454c57",
		reason:
			"Reconcile duplicate rows and enforce uniqueness after the Postgres cutover",
	}),
	"20261209140358_drop-wave-1c-leftover-tables": Object.freeze({
		name: "20261209140358_drop-wave-1c-leftover-tables",
		sha256: "9e344035bc168a209286dfa5641c78e2f1689f29ba6addbe3e533ecafa501177",
		reason:
			"Drops items, jobs, app_templates and the citation checkpoint; apply after the Workers that stop reading them are live",
		afterRelease: true,
	}),
	"20261210200213_drop-superseded-catalog-search-indexes": Object.freeze({
		name: "20261210200213_drop-superseded-catalog-search-indexes",
		sha256: "a842d79136ee33aa50ecd1107db8d06664fcab0c53bf1fa060fffe6038cf6375",
		reason:
			"Drops the translate() catalog search indexes; apply after a60213cbac or a descendant serves catalog search",
		afterRelease: true,
	}),
	"20261221051457_commitment-wake-outbox-triggers": Object.freeze({
		name: "20261221051457_commitment-wake-outbox-triggers",
		sha256: "b06950f68a3f089a08315c7cced73655c7ab356f95d4c89b43f5cef4b5c4a401",
		reason: "Review the commitment wake writer triggers before applying them",
	}),
	"20261223161450_restore_core_integrity_guards": Object.freeze({
		name: "20261223161450_restore_core_integrity_guards",
		sha256: "a17bb72c49e28c25a04cfb49eab028d11fef3469081e46a6da0809bf33ef4978",
		reason:
			"Validate existing records and obtain database owner approval before enforcement",
	}),
	"20261223195811_require_work_admission_revision": Object.freeze({
		name: "20261223195811_require_work_admission_revision",
		sha256: "fba59eb63fd14d298e5662aa1a19037c76c0e6375aa043143564d17392d169ba",
		reason:
			"Tightens Work revisions; released code sets every revision explicitly, so apply it with database owner approval once the Workers are live",
		afterRelease: true,
	}),
	"20261227164508_drop-shared-computer-calls": Object.freeze({
		name: "20261227164508_drop-shared-computer-calls",
		sha256: "d90500779577c202aebea20aff8ae88030f9fa914ca7c33c9f4ac89b3f1ab0a1",
		reason:
			"Drops the shared machine_tool_calls table; apply after the API that stops reading it is live and the approved backup of its 5016 rows is taken",
		afterRelease: true,
	}),
	"20261228035855_drop-member-column-keep-copy": Object.freeze({
		name: "20261228035855_drop-member-column-keep-copy",
		sha256: "953d95b414e8781581ec146552fffa19ef43db8471bb15723aaf43fdaca3c820",
		reason:
			"Ends the tedi's own membership and drops organization_members.descope_user_id, keeping every old value in one platform_cron_checkpoints row; apply after every Worker that stops reading the column is live",
		afterRelease: true,
	}),
});
