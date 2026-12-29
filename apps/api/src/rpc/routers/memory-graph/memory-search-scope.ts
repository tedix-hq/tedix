import {
	type BoundedFactCount,
	countActiveFactsUpTo,
} from "@tedix/db/queries/memory-graph/fact-search";
import { isPlatformPrincipal } from "@tedix/auth/types";
import type { Tedi } from "@tedix/db/schema/tedis";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";

// `totalFacts` on a search result is informational. An exact count read every
// active fact of the org (30k rows per search on 2026-10-22), so the count stops
// at FACT_COUNT_CAP and larger orgs get a lower bound flagged as approximate.
// Searches arrive in bursts, so an isolate reuses one count for a minute.
const FACT_COUNT_CAP = 1_000;
const FACT_COUNT_TTL_MS = 60_000;
const factCounts = new Map<
	string,
	{ value: BoundedFactCount; expiresAt: number }
>();

export async function recentFactCount(
	db: Parameters<typeof countActiveFactsUpTo>[0],
	orgId: string,
): Promise<BoundedFactCount> {
	const now = Date.now();
	const cached = factCounts.get(orgId);
	if (cached && cached.expiresAt > now) return cached.value;
	const value = await countActiveFactsUpTo(
		db,
		{ organizationId: orgId },
		FACT_COUNT_CAP,
	);
	if (factCounts.size >= 500) factCounts.clear();
	factCounts.set(orgId, { value, expiresAt: now + FACT_COUNT_TTL_MS });
	return value;
}

// An expired count can still serve as an approximate fallback.
export function lastFactCount(orgId: string): number | undefined {
	return factCounts.get(orgId)?.value.count;
}

/**
 * What a tedi keeps to itself is not a teammate's to read: only its owner, or
 * the platform that runs it.
 */
export function readsPrivateMemoryOf(
	tedi: Pick<Tedi, "scope" | "ownerUserId">,
	context: BaseContext,
): boolean {
	if (context.authType !== "user") return isPlatformPrincipal(context);
	return (
		tedi.scope === "personal" &&
		!!tedi.ownerUserId &&
		tedi.ownerUserId === context.user?.sub
	);
}

// A private fact is readable only by its owning tedi, so a tedi principal
// reads as itself and cannot name another tedi to borrow its scope.
export function callerTediScope(
	inputTediId: string | undefined,
	context: { tediId?: string },
): string | undefined {
	if (!context.tediId) return inputTediId;
	if (inputTediId && inputTediId !== context.tediId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi may only read its own private memory",
		);
	}
	return context.tediId;
}
