import type {
	BrainAuditDeps,
	BrainAuditInput,
	BrainAuditResult,
	BrainAuditScope,
} from "./memory-audit";
import type { SQL } from "drizzle-orm";
import { factOpenTo } from "./memory-graph/readable-by";
import { trimmedString } from "@tedix/worker-kit/text";

export type QueryValue = string | number | null | SQL;

export type WhereClause = {
	sql: string;
	params: QueryValue[];
	scopeOnlySql: string;
	scopeOnlyParams: QueryValue[];
};

type AuditScope = Pick<BrainAuditDeps, "organizationId" | "tediId" | "reader">;

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

export function normalizeInput(
	input: BrainAuditInput,
): BrainAuditResult["filters"] {
	const scope = isOneOf(input.scope, ["self", "org", "visible", "all"])
		? input.scope
		: "self";
	const topicKeyState = isOneOf(input.topic_key_state, [
		"any",
		"missing",
		"present",
	])
		? input.topic_key_state
		: "any";
	const orderBy = isOneOf(input.order_by, ["created_desc", "updated_desc"])
		? input.order_by
		: "created_desc";
	return {
		scope,
		topic_key_state: topicKeyState,
		review_status: trimmedString(input.review_status),
		priority: trimmedString(input.priority),
		use_policy: trimmedString(input.use_policy),
		fact_type: trimmedString(input.fact_type),
		status: trimmedString(input.status),
		source_session_id: trimmedString(input.source_session_id),
		source_prefix: trimmedString(input.source_prefix),
		producer: trimmedString(input.producer),
		search: trimmedString(input.search),
		include_archived: input.include_archived === true,
		limit: clampInteger(input.limit, DEFAULT_LIMIT, 1, MAX_LIMIT),
		offset: clampInteger(input.offset, 0, 0, 100_000),
		order_by: orderBy,
	};
}

export function buildWhereClause(
	deps: AuditScope,
	input: BrainAuditResult["filters"],
): WhereClause {
	const scope = buildScopeClause(deps, input.scope);
	// Unapproved rules are read on the Rules page only.
	const clauses = [
		...scope.clauses,
		"NOT (coalesce(review_status, '') IN ('pending', 'superseded') AND coalesce(topic_key, '') LIKE 'learning-feed:%')",
		// What one chat taught is read in that chat, not in an audit.
		"coalesce(visibility, '') <> 'workspace'",
		"NOT (coalesce(visibility, '') = 'private' AND coalesce(source_session_id, '') LIKE '%:guest:%')",
	];
	const params = [...scope.params];

	if (!input.include_archived) {
		clauses.push("archived_at IS NULL");
	}
	if (input.topic_key_state === "missing") {
		clauses.push("(topic_key IS NULL OR trim(topic_key) = '')");
	}
	if (input.topic_key_state === "present") {
		clauses.push("(topic_key IS NOT NULL AND trim(topic_key) <> '')");
	}
	addExactFilter(clauses, params, "review_status", input.review_status);
	addExactFilter(clauses, params, "priority", input.priority);
	addExactFilter(clauses, params, "use_policy", input.use_policy);
	addExactFilter(clauses, params, "fact_type", input.fact_type);
	addExactFilter(clauses, params, "status", input.status);
	addExactFilter(clauses, params, "source_session_id", input.source_session_id);
	// Literal matches preserve user-supplied percent signs and underscores.
	if (input.source_prefix) {
		clauses.push("substr(lower(source),1,length(lower(?))) = lower(?)");
		params.push(input.source_prefix, input.source_prefix);
	}
	if (input.producer) {
		clauses.push("(metadata ->> 'producer') = ?");
		params.push(input.producer);
	}
	if (input.search) {
		clauses.push(
			"(replace(lower(content), lower(?), '') <> lower(content) OR replace(lower(summary), lower(?), '') <> lower(summary))",
		);
		params.push(input.search, input.search);
	}

	return {
		sql: `WHERE ${clauses.join(" AND ")}`,
		params,
		scopeOnlySql: `WHERE ${scope.clauses.join(" AND ")}`,
		scopeOnlyParams: scope.params,
	};
}

function buildScopeClause(
	deps: AuditScope,
	scope: BrainAuditScope,
): { clauses: string[]; params: QueryValue[] } {
	const clauses = ["organization_id = ?"];
	const params: QueryValue[] = [deps.organizationId];
	if (scope === "self") {
		clauses.push("tedi_id = ?");
		params.push(deps.tediId);
	}
	if (scope === "org") {
		clauses.push(
			"(tedi_id IS NULL OR memory_scope IN ('org', 'kernel') OR visibility IN ('shared', 'org'))",
		);
	}
	if (scope === "visible") {
		clauses.push(
			"(tedi_id = ? OR tedi_id IS NULL OR memory_scope IN ('org', 'kernel') OR visibility IN ('shared', 'org'))",
		);
		params.push(deps.tediId);
	}
	// Another person's or tedi's private facts are nobody else's to audit.
	if (deps.reader) {
		clauses.push("?");
		params.push(factOpenTo(deps.reader));
	} else {
		clauses.push("(coalesce(visibility, '') <> 'private' OR tedi_id = ?)");
		params.push(deps.tediId);
	}
	return { clauses, params };
}

function addExactFilter(
	clauses: string[],
	params: QueryValue[],
	column: string,
	value: string | undefined,
): void {
	if (!value || value === "any") return;
	clauses.push(`${column} = ?`);
	params.push(value);
}

function clampInteger(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(Math.max(Math.trunc(value), min), max);
}

function isOneOf<T extends string>(
	value: unknown,
	allowed: readonly T[],
): value is T {
	return typeof value === "string" && allowed.includes(value as T);
}
