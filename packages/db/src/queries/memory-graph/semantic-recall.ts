import { Buffer } from "node:buffer";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts, memoryFactVectors } from "../../schema-pg/tables/memory";
import { normalizeTenantScope } from "../../tenant-scope";
import {
	eligibleColumns,
	notHeld,
	POSTGRES_RECALL_POOL,
	withinBudget,
} from "./recall-query";
import type { RecallCandidate, RecallScope } from "./recall-types";

/** Matches by meaning passed on to the fusion. */
const SEMANTIC_RECALL_LIMIT = 3;
/**
 * Cosine similarity of `@cf/baai/bge-m3` below which a memory is not about the
 * question. The model has no zero point: unrelated texts score 0.3 to 0.5.
 */
const SEMANTIC_RECALL_MIN_SIMILARITY = 0.5;
/** Text of one memory sent to the embedding model. */
const VECTOR_TEXT_CHARS = 4_000;

export interface ConfirmedMemoryVector {
	factId: string;
	/** Null when no vector exists for this text and model yet. */
	vector: string | null;
	/** The text to embed; null when the stored vector is current. */
	text: string | null;
	contentHash: string;
}

/**
 * The organization's confirmed, team-visible memories with their vectors.
 * These are the few a person stood behind; automatic notes outnumber them a
 * thousandfold and stay with the word search. The hash ties a vector to the
 * text it was made from, so an edited memory is embedded again.
 */
export async function readConfirmedMemoryVectors(
	db: DbQueryClient,
	scope: RecallScope,
	model: string,
	budgetMs?: number,
): Promise<ConfirmedMemoryVector[]> {
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const text = sql`coalesce(${memoryFacts.summary}, '') || E'\\n' || ${memoryFacts.content}`;
	const hash = sql`md5(${text})`;
	return withinBudget(
		db,
		db
			.select({
				factId: sql<string>`${memoryFacts.id}`.as("vector_fact_id"),
				vector: sql<string | null>`${memoryFactVectors.vector}`.as(
					"current_vector",
				),
				text: sql<
					string | null
				>`CASE WHEN ${memoryFactVectors.factId} IS NULL THEN left(${text}, ${VECTOR_TEXT_CHARS}) END`.as(
					"text_to_embed",
				),
				contentHash: sql<string>`${hash}`.as("current_hash"),
			})
			.from(memoryFacts)
			.leftJoin(
				memoryFactVectors,
				and(
					eq(memoryFactVectors.factId, memoryFacts.id),
					eq(memoryFactVectors.model, model),
					sql`${memoryFactVectors.contentHash} = ${hash}`,
				),
			)
			.where(
				and(
					inArray(memoryFacts.visibility, ["org", "shared"]),
					eq(memoryFacts.reviewStatus, "confirmed"),
					eligibleColumns(db, scope),
					notHeld(),
				),
			)
			.limit(POSTGRES_RECALL_POOL),
		budgetMs,
	);
}

/** Keep the vector of a memory's current text; a newer text replaces it. */
export async function saveMemoryVectors(
	db: DbQueryClient,
	model: string,
	rows: { factId: string; contentHash: string; vector: number[] }[],
): Promise<void> {
	if (!rows.length) return;
	// The memory may have been deleted since it was read.
	const values = sql.join(
		rows.map(
			(row) =>
				sql`(${row.factId}::text, ${row.contentHash}::text, ${encodeVector(row.vector)}::text)`,
		),
		sql`, `,
	);
	await db
		.insert(memoryFactVectors)
		.select(
			db
				.select({
					factId: memoryFacts.id,
					model: sql<string>`${model}::text`.as("model"),
					contentHash: sql<string>`embedded.content_hash`.as("content_hash"),
					vector: sql<string>`embedded.vector`.as("vector"),
				})
				.from(memoryFacts)
				.innerJoin(
					sql`(VALUES ${values}) AS embedded(fact_id, content_hash, vector)`,
					sql`embedded.fact_id = ${memoryFacts.id}`,
				),
		)
		.onConflictDoUpdate({
			target: memoryFactVectors.factId,
			set: {
				model: sql`excluded.model`,
				contentHash: sql`excluded.content_hash`,
				vector: sql`excluded.vector`,
			},
		});
}

/** Rank by cosine similarity: both sides are scaled to the same length. */
export function rankByMeaning(
	question: number[],
	memories: readonly ConfirmedMemoryVector[],
): RecallCandidate[] {
	const asked = unitVector(question);
	return memories
		.flatMap(({ factId, vector }) => {
			if (!vector) return [];
			const stored = decodeVector(vector);
			if (stored.length !== asked.length) return [];
			let dot = 0;
			let length = 0;
			for (let i = 0; i < stored.length; i++) {
				dot += stored[i]! * asked[i]!;
				length += stored[i]! ** 2;
			}
			const score = dot / Math.sqrt(length || 1);
			return score >= SEMANTIC_RECALL_MIN_SIMILARITY ? [{ factId, score }] : [];
		})
		.sort((a, b) => b.score - a.score || a.factId.localeCompare(b.factId))
		.slice(0, SEMANTIC_RECALL_LIMIT);
}

function unitVector(vector: number[]): number[] {
	const length = Math.hypot(...vector) || 1;
	return vector.map((value) => value / length);
}

/** One signed byte per dimension, as base64: 1.4 kB instead of 4 kB or more. */
function encodeVector(vector: number[]): string {
	const largest = vector.reduce((max, v) => Math.max(max, Math.abs(v)), 0) || 1;
	return Buffer.from(
		Int8Array.from(vector, (v) => Math.round((v / largest) * 127)).buffer,
	).toString("base64");
}

function decodeVector(vector: string): Int8Array {
	return new Int8Array(Uint8Array.from(Buffer.from(vector, "base64")).buffer);
}
