import { readRuntimeReplicaFirst } from "./runtime-core-store";
import { getTediRuntimeCanonicalIsolateId } from "@tedix/db/queries/tedi-runtime-bootstrap";
import { isOrphanedIsolateDo } from "./cron";
import type { RuntimeCronHost } from "./runtime-cron";

export function durableObjectReference(host: RuntimeCronHost): string {
	try {
		return host.name;
	} catch {
		// Legacy Agent objects created before PartyServer persisted its name can
		// still be addressed by an opaque Durable Object id. The log is the census
		// that decides when this fallback can go (Work 9e119a7a, tedi-13).
		const objectId = host.ctx.id.toString();
		console.warn("[legacy-census] Agent object without a persisted name", {
			census: "tedi-13",
			objectId,
		});
		return objectId;
	}
}

/**
 * Whether THIS DO is an orphaned (zombie) isolate — its own DO name is no
 * longer the tedi's canonical `isolate_agent_id` in D1. Fail-safe: resolves
 * the tediId from persisted DO state (a zombie keeps its own SQLite across a
 * rebind), reads the canonical id from D1, and only reports orphan on a
 * definite mismatch. A successful lookup with no row proves the tedi was
 * deleted, and a retired row proves it is out of service; both are definitive. Missing local identity, a present row with
 * no canonical id, and lookup errors remain fail-safe (`false`).
 */
export async function isOrphanedIsolateForCron(
	host: RuntimeCronHost,
): Promise<boolean> {
	const tediId = host.identityValue(host.state.tediId);
	if (!tediId) throw new Error("Canonical runtime identity is missing");
	const row = await readRuntimeReplicaFirst(host.env, (db) =>
		getTediRuntimeCanonicalIsolateId(db, tediId),
	);
	// A retired tedi keeps its row, but nothing should wake it: five retired
	// tedis still ran maintenance every five minutes on 22 Nov 2026.
	if (row.retired) return true;
	if (row.exists && !row.isolateAgentId)
		throw new Error("Canonical runtime custody is unresolved");
	// A successful query with no row proves this persisted DO outlived a hard
	// delete. A present row with no canonical isolate remains ambiguous and
	// therefore fail-safe (fire normally).
	return isOrphanedIsolateDo(
		host.durableObjectReference(),
		row.isolateAgentId,
		row.exists,
	);
}

/**
 * Agents 0.23 cancels the job before emitting schedule:cancel. A legacy
 * unnamed object's event may still throw; confirm removal through the public
 * scheduler API. Never query the retired cf_agents_schedules table.
 */
export async function confirmLegacyOrphanScheduleRemoval(
	host: RuntimeCronHost,
	scheduleIds: string[],
): Promise<string[]> {
	const deleted: string[] = [];
	for (const scheduleId of scheduleIds) {
		if (!(await host.getScheduleById(scheduleId))) deleted.push(scheduleId);
	}
	return deleted;
}

/**
 * Cancel every schedule only after this DO proves it is orphaned against the
 * canonical tedi row. This includes named cron jobs and the parent's
 * static maintenance tasks: leaving either class installed can wake a deleted
 * tedi and, for brain-digest maintenance, spend inference tokens. Public so an
 * operator can safely clean a known zombie
 * through a cross-script Durable Object RPC binding. An optional persisted-
 * slug allowlist lets an operator scan opaque object ids without touching any
 * other orphan; active tedis are always a no-op.
 */
export async function cleanupOrphanSchedules(
	host: RuntimeCronHost,
	input?: { expectedSlugs?: string[] },
): Promise<{
	doName: string;
	tediId: string;
	slug: string;
	orphaned: boolean;
	skippedReason?: "identity_missing" | "slug_mismatch";
	cancelledScheduleIds: string[];
	failedScheduleIds: string[];
	remainingScheduleIds: string[];
}> {
	const doName = host.durableObjectReference();
	const tediId = host.identityValue(host.state.tediId) ?? "";
	const slug = host.identityValue(host.state.slug) ?? "";
	if (!tediId || !slug) {
		return {
			doName,
			tediId,
			slug,
			orphaned: false,
			skippedReason: "identity_missing",
			cancelledScheduleIds: [],
			failedScheduleIds: [],
			remainingScheduleIds: [],
		};
	}
	const expectedSlugs = (input?.expectedSlugs ?? [])
		.map((value) => host.identityValue(value))
		.filter((value): value is string => Boolean(value))
		.slice(0, 8);
	if (expectedSlugs.length > 0 && !expectedSlugs.includes(slug)) {
		return {
			doName,
			tediId,
			slug,
			orphaned: false,
			skippedReason: "slug_mismatch",
			cancelledScheduleIds: [],
			failedScheduleIds: [],
			remainingScheduleIds: [],
		};
	}
	if (!(await host.isOrphanedIsolateForCron())) {
		return {
			doName,
			tediId,
			slug,
			orphaned: false,
			cancelledScheduleIds: [],
			failedScheduleIds: [],
			remainingScheduleIds: [],
		};
	}

	const orphanSchedules = await host.listSchedules();
	const cancelledScheduleIds: string[] = [];
	const failedScheduleIds: string[] = [];
	const legacyFallbackScheduleIds: string[] = [];
	const isLegacyUnnamedObject = doName === host.ctx.id.toString();
	for (const schedule of orphanSchedules) {
		try {
			const cancelled = await host.cancelSchedule(schedule.id);
			if (cancelled) cancelledScheduleIds.push(schedule.id);
			else failedScheduleIds.push(schedule.id);
		} catch {
			if (isLegacyUnnamedObject) {
				legacyFallbackScheduleIds.push(schedule.id);
			} else {
				failedScheduleIds.push(schedule.id);
			}
		}
	}
	if (legacyFallbackScheduleIds.length > 0) {
		const fallbackDeleted = new Set(
			await host.confirmLegacyOrphanScheduleRemoval(legacyFallbackScheduleIds),
		);
		for (const scheduleId of legacyFallbackScheduleIds) {
			if (fallbackDeleted.has(scheduleId)) {
				cancelledScheduleIds.push(scheduleId);
			} else {
				failedScheduleIds.push(scheduleId);
			}
		}
	}
	const remainingScheduleIds = (await host.listSchedules()).map(
		(schedule) => schedule.id,
	);
	return {
		doName,
		tediId,
		slug,
		orphaned: true,
		cancelledScheduleIds,
		failedScheduleIds,
		remainingScheduleIds,
	};
}
