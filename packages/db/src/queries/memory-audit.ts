import { sql as statementSql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreStore } from "../core-store/dialect";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import {
	buildWhereClause,
	normalizeInput,
	type QueryValue,
	type WhereClause,
} from "./memory-audit-filters";

export type BrainAuditScope = "self" | "org" | "visible" | "all";
export type BrainAuditTopicKeyState = "any" | "missing" | "present";
export type BrainAuditOrderBy = "created_desc" | "updated_desc";

export type BrainAuditInput = {
	scope?: BrainAuditScope;
	topic_key_state?: BrainAuditTopicKeyState;
	review_status?: string;
	priority?: string;
	use_policy?: string;
	fact_type?: string;
	status?: string;
	source_session_id?: string;
	source_prefix?: string;
	producer?: string;
	search?: string;
	include_archived?: boolean;
	limit?: number;
	offset?: number;
	order_by?: BrainAuditOrderBy;
};

export type BrainAuditFact = {
	id: string;
	tediId: string | null;
	contentPreview: string;
	summary: string | null;
	factType: string;
	confidence: number;
	status: string | null;
	source: string | null;
	sourceSessionId: string | null;
	topicKey: string | null;
	memoryScope: string | null;
	usePolicy: string | null;
	reviewStatus: string | null;
	metadata: unknown;
	producer: string | null;
	sourceKind: string | null;
	priority: string | null;
	visibility: string | null;
	promotedFrom: string | null;
	promotedAt: string | null;
	archivedAt: string | null;
	createdAt: string | null;
	updatedAt: string | null;
};

export type BrainAuditResult = {
	ok: true;
	filters: Required<
		Pick<
			BrainAuditInput,
			| "scope"
			| "topic_key_state"
			| "include_archived"
			| "limit"
			| "offset"
			| "order_by"
		>
	> &
		Omit<
			BrainAuditInput,
			| "scope"
			| "topic_key_state"
			| "include_archived"
			| "limit"
			| "offset"
			| "order_by"
		>;
	counts: {
		total: number;
		activePendingMissingTopicKey: number;
		byReviewStatus: Record<string, number>;
		byPriority: Record<string, number>;
		byFactType: Record<string, number>;
		byProducer: Record<string, number>;
	};
	facts: BrainAuditFact[];
	nextOffset: number | null;
};

export interface BrainAuditDeps extends TenantScope {
	db:
		| DbQueryClient
		| {
				prepare(sql: string): {
					bind(...args: QueryValue[]): {
						first<T>(): Promise<T | null>;
						all<T>(): Promise<{ results?: T[] }>;
					};
				};
		  };
	tediId: string;
}

const GROUP_COLUMNS = {
	review_status: "review_status",
	priority: "priority",
	fact_type: "fact_type",
	producer: "json_extract(metadata, '$.producer')",
} as const;

const ORDER_BY_SQL: Record<BrainAuditOrderBy, string> = {
	created_desc: "created_at DESC, id ASC",
	updated_desc: "updated_at DESC, id ASC",
};

export async function auditMemoryGraph(
	deps: BrainAuditDeps,
	input: BrainAuditInput = {},
): Promise<BrainAuditResult> {
	deps = { ...deps, ...normalizeTenantScope(deps) };
	const filters = normalizeInput(input);
	const where = buildWhereClause(deps, filters);
	const orderBy = ORDER_BY_SQL[filters.order_by];

	const facts = await runAll<MemoryFactRow>(
		deps.db,
		`
			SELECT
				id,
				tedi_id AS tediId,
				substr(content, 1, 1200) AS contentPreview,
				summary,
				fact_type AS factType,
				confidence,
				status,
				source,
				source_session_id AS sourceSessionId,
				topic_key AS topicKey,
				memory_scope AS memoryScope,
				use_policy AS usePolicy,
				review_status AS reviewStatus,
				metadata,
				json_extract(metadata, '$.producer') AS producer,
				json_extract(metadata, '$.sourceKind') AS sourceKind,
				priority,
				visibility,
				promoted_from AS promotedFrom,
				promoted_at AS promotedAt,
				archived_at AS archivedAt,
				created_at AS createdAt,
				updated_at AS updatedAt
			FROM memory_facts
			${where.sql}
			ORDER BY ${orderBy}
			LIMIT ? OFFSET ?
		`,
		[...where.params, filters.limit, filters.offset],
	);

	const totalRow = await runFirst<CountRow>(
		deps.db,
		`SELECT COUNT(*) AS count FROM memory_facts ${where.sql}`,
		where.params,
	);
	const activePendingMissingTopicKeyRow = await runFirst<CountRow>(
		deps.db,
		`
			SELECT COUNT(*) AS count
			FROM memory_facts
			${where.scopeOnlySql}
			  AND archived_at IS NULL
			  AND review_status = 'pending'
			  AND priority = 'active'
			  AND (topic_key IS NULL OR trim(topic_key) = '')
		`,
		where.scopeOnlyParams,
	);

	const total = numberFromCount(totalRow?.count);
	return {
		ok: true,
		filters,
		counts: {
			total,
			activePendingMissingTopicKey: numberFromCount(
				activePendingMissingTopicKeyRow?.count,
			),
			byReviewStatus: await groupCounts(
				deps.db,
				GROUP_COLUMNS.review_status,
				where,
			),
			byPriority: await groupCounts(deps.db, GROUP_COLUMNS.priority, where),
			byFactType: await groupCounts(deps.db, GROUP_COLUMNS.fact_type, where),
			byProducer: await groupCounts(deps.db, GROUP_COLUMNS.producer, where),
		},
		facts: facts.map(shapeFact),
		nextOffset:
			filters.offset + facts.length < total
				? filters.offset + facts.length
				: null,
	};
}

async function groupCounts(
	db: BrainAuditDeps["db"],
	columnSql: string,
	where: WhereClause,
): Promise<Record<string, number>> {
	const rows = await runAll<GroupCountRow>(
		db,
		`
			SELECT COALESCE(${columnSql}, '__null__') AS value, COUNT(*) AS count
			FROM memory_facts
			${where.sql}
			GROUP BY ${columnSql}
			ORDER BY count DESC, value ASC
			LIMIT 50
		`,
		where.params,
	);
	return Object.fromEntries(
		rows.map((row) => [String(row.value), numberFromCount(row.count)]),
	);
}

// Raw D1 executors remain supported for the tenant SQLite and runtime callers.
function auditStatement(
	db: DbQueryClient,
	query: string,
	params: QueryValue[],
) {
	if (coreStore(db) === "postgres") {
		query = query
			.replace(
				/json_extract\(metadata, '\$\.([A-Za-z]+)'\)/g,
				"(metadata ->> '$1')",
			)
			.replace(/\binstr\(/g, "strpos(")
			.replace(/\bAS ([A-Za-z][A-Za-z0-9]*)/g, 'AS "$1"');
	}
	const parts = query.split("?");
	return statementSql.join(
		parts.flatMap((part, i) =>
			i === 0
				? [statementSql.raw(part)]
				: [statementSql`${params[i - 1]}`, statementSql.raw(part)],
		),
		statementSql.raw(""),
	);
}
async function runFirst<T extends object>(
	db: BrainAuditDeps["db"],
	sql: string,
	params: QueryValue[],
): Promise<T | null> {
	if (!("prepare" in db))
		return (await db.all<T>(auditStatement(db, sql, params)))[0] ?? null;
	return db
		.prepare(sql)
		.bind(...params)
		.first<T>();
}

async function runAll<T extends object>(
	db: BrainAuditDeps["db"],
	sql: string,
	params: QueryValue[],
): Promise<T[]> {
	if (!("prepare" in db)) return db.all<T>(auditStatement(db, sql, params));
	const result = await db
		.prepare(sql)
		.bind(...params)
		.all<T>();
	return result.results ?? [];
}

function shapeFact(row: MemoryFactRow): BrainAuditFact {
	return {
		...row,
		confidence:
			typeof row.confidence === "number"
				? row.confidence
				: Number(row.confidence ?? 0),
		metadata: parseMetadata(row.metadata),
	};
}

function parseMetadata(value: unknown): unknown {
	if (typeof value !== "string") return value ?? null;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function numberFromCount(value: unknown): number {
	return typeof value === "number" ? value : Number(value ?? 0);
}

type CountRow = { count: number | string | null };
type GroupCountRow = { value: string | null; count: number | string | null };
type MemoryFactRow = Omit<BrainAuditFact, "metadata"> & {
	metadata: unknown;
	confidence: number | string | null;
};
