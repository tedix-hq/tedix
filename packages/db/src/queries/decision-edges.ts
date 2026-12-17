import {
	DECISION_GRAPH_EDGE_ENDPOINTS,
	type DecisionGraphEdge,
	type DecisionGraphEdgeKind,
	type DecisionGraphNode,
} from "@tedix/api-contract/schemas/decision-graph";
import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type DecisionEdgeRow,
	decisionEdges as d1DecisionEdges,
} from "../schema/decision-graph";

/** Max edges per upsert call. */
export const DECISION_EDGE_UPSERT_LIMIT = 500;
/** 14 bound values per row; 6 rows keeps each statement under 100. */
const UPSERT_ROWS_PER_STATEMENT = 6;
/** Max ids bound into one `IN (...)` list. */
export const FRONTIER_LIMIT = 50;
/** Max edges read per traversal round or lookup. */
export const EDGE_READ_LIMIT = 50;
const NOTE_MAX_CHARS = 280;

/** Edge kinds followed outward when building a card's chain. */
export const CHAIN_EDGE_KINDS: DecisionGraphEdgeKind[] = [
	"card_from_work",
	"card_answers",
	"decided_by",
	"evidence",
	"involves",
	"supersedes",
];
export const DECISION_EDGE_KINDS: DecisionGraphEdgeKind[] = [
	"decided_by",
	"card_answers",
];

export type DecisionEdgeInput = {
	kind: DecisionGraphEdgeKind;
	from: DecisionGraphNode;
	to: DecisionGraphNode;
	/** Writer that recorded the fact, e.g. `deck`, `approval`, `backfill`. */
	source: string;
	/** 0..1, default 1. */
	confidence?: number;
	evidenceRef?: string | null;
	/** Short plain-English label for the target. Never a secret value. */
	note?: string | null;
	/** When the fact happened (ISO 8601); defaults to now. */
	occurredAt?: string;
};

export type UpsertDecisionEdgesResult = { written: number };

export class DecisionEdgeValidationError extends Error {
	override name = "DecisionEdgeValidationError";
}

function edgeKey(edge: DecisionEdgeInput) {
	return [
		edge.from.kind,
		edge.from.id,
		edge.kind,
		edge.to.kind,
		edge.to.id,
	].join("\u0000");
}

function toIso(value: string, label: string) {
	const time = Date.parse(value);
	if (!Number.isFinite(time)) {
		throw new DecisionEdgeValidationError(`${label} is not a valid date`);
	}
	return new Date(time).toISOString();
}

function validateEdge(edge: DecisionEdgeInput) {
	const endpoints = DECISION_GRAPH_EDGE_ENDPOINTS[edge.kind];
	if (!endpoints) {
		throw new DecisionEdgeValidationError(`Unknown edge kind ${edge.kind}`);
	}
	if (!endpoints.from.includes(edge.from.kind)) {
		throw new DecisionEdgeValidationError(
			`${edge.kind} cannot start at ${edge.from.kind}`,
		);
	}
	if (!endpoints.to.includes(edge.to.kind)) {
		throw new DecisionEdgeValidationError(
			`${edge.kind} cannot end at ${edge.to.kind}`,
		);
	}
	if (!edge.from.id || !edge.to.id) {
		throw new DecisionEdgeValidationError("Edge endpoints need ids");
	}
	if (edge.from.kind === edge.to.kind && edge.from.id === edge.to.id) {
		throw new DecisionEdgeValidationError("An edge cannot point at itself");
	}
	if (!edge.source.trim()) {
		throw new DecisionEdgeValidationError("Edge source is required");
	}
	const confidence = edge.confidence ?? 1;
	if (!(confidence >= 0 && confidence <= 1)) {
		throw new DecisionEdgeValidationError("Confidence must be within 0..1");
	}
}

/**
 * Idempotent on (orgId, from, kind, to). A repeat write refreshes source,
 * confidence, evidence and note, and keeps the earliest `occurredAt`.
 */
export async function upsertDecisionEdges(
	db: DbQueryClient,
	orgId: string,
	edges: readonly DecisionEdgeInput[],
): Promise<UpsertDecisionEdgesResult> {
	const decisionEdges = coreTable(db, d1DecisionEdges);
	if (edges.length > DECISION_EDGE_UPSERT_LIMIT) {
		throw new DecisionEdgeValidationError(
			`At most ${DECISION_EDGE_UPSERT_LIMIT} edges per call`,
		);
	}
	const unique = new Map<string, DecisionEdgeInput>();
	for (const edge of edges) {
		validateEdge(edge);
		unique.set(edgeKey(edge), edge);
	}
	if (unique.size === 0) return { written: 0 };

	const now = new Date().toISOString();
	const rows = [...unique.values()].map((edge) => ({
		id: crypto.randomUUID(),
		orgId,
		fromKind: edge.from.kind,
		fromId: edge.from.id,
		kind: edge.kind,
		toKind: edge.to.kind,
		toId: edge.to.id,
		source: edge.source.trim(),
		confidence: edge.confidence ?? 1,
		evidenceRef: edge.evidenceRef ?? null,
		note: edge.note?.trim().slice(0, NOTE_MAX_CHARS) || null,
		occurredAt: edge.occurredAt ? toIso(edge.occurredAt, "occurredAt") : now,
		createdAt: now,
		updatedAt: now,
	}));

	const statements = [];
	for (let i = 0; i < rows.length; i += UPSERT_ROWS_PER_STATEMENT) {
		statements.push(
			db
				.insert(decisionEdges)
				.values(rows.slice(i, i + UPSERT_ROWS_PER_STATEMENT))
				.onConflictDoUpdate({
					target: [
						decisionEdges.orgId,
						decisionEdges.fromId,
						decisionEdges.fromKind,
						decisionEdges.kind,
						decisionEdges.toId,
						decisionEdges.toKind,
					],
					set: {
						source: sql`excluded.source`,
						confidence: sql`excluded.confidence`,
						evidenceRef: sql`excluded.evidence_ref`,
						note: sql`excluded.note`,
						occurredAt:
							coreStore(db) === "postgres"
								? sql`least(${decisionEdges.occurredAt}, excluded.occurred_at)`
								: sql`min(${decisionEdges.occurredAt}, excluded.occurred_at)`,
						updatedAt: sql`excluded.updated_at`,
					},
				}),
		);
	}
	const [first, ...rest] = statements;
	await db.batch([first!, ...rest]);
	return { written: rows.length };
}

export function toEdge(row: DecisionEdgeRow): DecisionGraphEdge {
	return {
		id: row.id,
		kind: row.kind,
		from: { kind: row.fromKind, id: row.fromId },
		to: { kind: row.toKind, id: row.toId },
		source: row.source,
		confidence: row.confidence,
		evidenceRef: row.evidenceRef,
		note: row.note,
		occurredAt: row.occurredAt,
		createdAt: row.createdAt,
	};
}

export function selectEdges(db: DbQueryClient) {
	const decisionEdges = coreTable(db, d1DecisionEdges);
	return db.select().from(decisionEdges);
}

export function boundedIds(ids: readonly string[]) {
	return [...new Set(ids.filter(Boolean))].slice(0, FRONTIER_LIMIT);
}

/** One edge row for the graph projection drain; null once deleted. */
export async function getDecisionEdgeForProjection(
	db: DbQueryClient,
	input: { organizationId: string; edgeId: string },
): Promise<DecisionEdgeRow | null> {
	const decisionEdges = coreTable(db, d1DecisionEdges);
	const [row] = await selectEdges(db)
		.where(
			and(
				eq(decisionEdges.id, input.edgeId),
				eq(decisionEdges.orgId, input.organizationId),
			),
		)
		.limit(1);
	return row ?? null;
}
