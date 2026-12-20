import { and, asc, type SQL } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import type { FactChangeRecorder } from "./fact-change-recorder";

/**
 * Admit a bounded set of lifecycle changes before mutating rows. Returns null
 * when the recorder does not reserve budget slots.
 */
export async function cappedLifecycleFactIds(
	db: DbClient,
	organizationId: string,
	conditions: SQL<unknown>[],
	recordChange: FactChangeRecorder | undefined,
): Promise<string[] | null> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	if (!recordChange?.reserve) return null;
	const remaining = recordChange.remaining
		? await recordChange.remaining(organizationId)
		: Number.MAX_SAFE_INTEGER;
	const maxCandidates = Math.max(0, Math.floor(remaining));
	if (maxCandidates === 0) return [];
	const candidates = await db
		.select({ id: memoryFacts.id })
		.from(memoryFacts)
		.where(and(...conditions))
		.orderBy(asc(memoryFacts.createdAt), asc(memoryFacts.id))
		.limit(maxCandidates);
	if (candidates.length === 0) return [];
	const allowed = await recordChange.reserve(organizationId, candidates.length);
	return candidates.slice(0, allowed).map((row) => row.id);
}
