import {
	anyIds,
	jsonParameter,
	jsonRead,
	jsonType,
} from "../../core-store/pg-sql";
import {
	workInteractionCardPresentations,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import { and, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { chunkForBoundParams } from "../../utils/batch";
import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import {
	type workInteractionCardPresentations as presentationsTable,
	type workInteractions as interactionsTable,
} from "../../schema/work-interactions";

/** The new display copy with `copyHistory` set to `history` (a JSON array). */
function withCopyHistory(
	db: object,
	presentation: DecisionCardPresentation,
	history: SQL,
): SQL {
	return sql`jsonb_set(${jsonParameter(presentation)}, '{copyHistory}', ${history}, true)`;
}

function displayCopy(presentation: DecisionCardPresentation) {
	const { copyHistory: _, ...copy } =
		presentation as DecisionCardPresentation & { copyHistory?: unknown[] };
	return copy;
}

/** Display copy is a projection; the canonical request and its version stay immutable. */
export async function saveDecisionCardPresentation(
	db: DbQueryClient,
	input: {
		orgId: string;
		requestId: string;
		personId: string;
		expectedVersion: number;
		presentation: DecisionCardPresentation;
	},
) {
	const updatedAt = new Date().toISOString();
	const previous = jsonRead(
		workInteractions.metadata,
		["cardPresentation"],
		"json",
	);
	const stored = workInteractionCardPresentations.presentation;
	const [saved] = await db
		.insert(workInteractionCardPresentations)
		.select(
			db
				.select({
					orgId: workInteractions.orgId,
					interactionId: workInteractions.id,
					personId: sql<string>`${workInteractions.targetId}`.as("person_id"),
					requestVersion: workInteractions.version,
					presentation: sql<DecisionCardPresentation>`${withCopyHistory(
						db,
						input.presentation,
						sql`CASE WHEN ${jsonType(workInteractions.metadata, ["cardPresentation"])} = 'object'
 THEN ${sql`jsonb_build_array(${previous})`}
 ELSE ${sql`'[]'::jsonb`} END`,
					)}`.as("presentation"),
					updatedAt: sql<string>`${updatedAt}`.as("updated_at"),
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, input.orgId),
						eq(workInteractions.id, input.requestId),
						eq(workInteractions.targetType, "user"),
						eq(workInteractions.targetId, input.personId),
						eq(workInteractions.status, "open"),
						or(
							isNull(workInteractions.expiresAt),
							gt(workInteractions.expiresAt, updatedAt),
						),
						eq(workInteractions.version, input.expectedVersion),
					),
				),
		)
		.onConflictDoUpdate({
			target: [
				workInteractionCardPresentations.orgId,
				workInteractionCardPresentations.interactionId,
			],
			set: {
				personId: input.personId,
				requestVersion: input.expectedVersion,
				// Append the previous projection atomically with its replacement.
				presentation: sql<DecisionCardPresentation>`${withCopyHistory(
					db,
					input.presentation,
					sql`coalesce(${stored} -> 'copyHistory', '[]'::jsonb) || jsonb_build_array(${stored} - 'copyHistory')`,
				)}`,
				updatedAt,
			},
		})
		.returning();
	return saved
		? { ...saved, presentation: displayCopy(saved.presentation) }
		: null;
}

export function buildDecisionCardPresentationsStatement(
	db: DbQueryClient,
	input: {
		orgId: string;
		personId: string;
		interactionIds: readonly string[];
	},
) {
	return db
		.select()
		.from(workInteractionCardPresentations)
		.where(
			and(
				eq(workInteractionCardPresentations.orgId, input.orgId),
				eq(workInteractionCardPresentations.personId, input.personId),
				anyIds(
					workInteractionCardPresentations.interactionId,
					input.interactionIds,
				),
			),
		);
}

export function formatDecisionCardPresentationRows(
	rows: (typeof presentationsTable.$inferSelect)[],
	versions: ReadonlyMap<string, number>,
) {
	return rows
		.filter((row) => versions.get(row.interactionId) === row.requestVersion)
		.map((row) => ({
			...row,
			presentation: displayCopy(row.presentation),
		}));
}

export async function listDecisionCardPresentations(
	db: DbQueryClient,
	input: {
		orgId: string;
		personId: string | null;
		requests: Pick<
			typeof interactionsTable.$inferSelect,
			"id" | "version" | "targetType" | "targetId"
		>[];
	},
) {
	const requests = input.requests.filter(
		(r) => r.targetType === "user" && r.targetId === input.personId,
	);
	if (!input.personId || !requests.length) return [];
	const versions = new Map(requests.map((r) => [r.id, r.version]));
	const rows = await buildDecisionCardPresentationsStatement(db, {
		orgId: input.orgId,
		personId: input.personId,
		interactionIds: [...versions.keys()],
	});
	return formatDecisionCardPresentationRows(rows, versions);
}
