import { readRuntimeReplicaFirst } from "./runtime-core-store";
import { getTediRuntimeCanonicalIsolateId } from "@tedix/db/queries/tedi-runtime-bootstrap";
import type { RuntimeCronHost } from "./runtime-cron";

/**
 * Whether the DO executing a cron fire is an orphaned (zombie) isolate.
 *
 * A rebind (`performRebindIsolate`, apps/api) repoints a tedi's canonical
 * `isolate_agent_id` to a fresh Durable Object to escape a wedged one — but it
 * never cancels the old DO's SDK schedules. Cloudflare wakes a DO to run a
 * pending alarm even when nothing routes to it, so every rebind leaves a full
 * copy of the tedi's cron fleet firing forever: invisibly (the `cron` tool
 * routes to the current DO, so `list`/`remove` never see the orphans) and
 * expensively (each fire is a full agent turn), multiplying a tedi's cron
 * fires by the number of orphaned DOs.
 *
 * The self-heal needs no zombie DO names (unrecoverable — no audit chain, and
 * `runtime_external_id` is null): on each fire, a DO compares its own name to
 * the tedi's canonical `isolate_agent_id` in D1. An orphan cancels its own
 * schedules and stops. Every zombie self-terminates within one fire cycle.
 *
 * Fail-safe is the whole point: this decides whether a DO kills its own CRONS,
 * so a false positive would silently disable the live fleet (watchers, safety
 * nets, everything). It returns `true` only on a definite mismatch — both ids
 * present and different — or when a successful canonical lookup proves the
 * tedi row was deleted. Any ambiguity (missing own name while a row is present,
 * unknown/empty canonical on a present row, or a failed lookup) returns
 * `false`: the DO fires normally. The safe failure direction is "an uncertain
 * orphan keeps firing", never "the live DO dies".
 */
export function isOrphanedIsolateDo(
	ownDoName: string | null | undefined,
	canonicalIsolateAgentId: string | null | undefined,
	canonicalTediExists = true,
): boolean {
	// A completed canonical lookup that finds no tedi row is definitive deletion,
	// not ambiguity. The persisted tedi identity is then sufficient proof even
	// for legacy objects whose PartyServer name was never stored.
	if (!canonicalTediExists) return true;
	const own = (ownDoName ?? "").trim();
	if (!own) return false;
	const canonical = (canonicalIsolateAgentId ?? "").trim();
	if (!canonical) return false;
	return own !== canonical;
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
	return isOrphanedIsolateDo(host.name, row.isolateAgentId, row.exists);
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
	const doName = host.name;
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
	for (const schedule of orphanSchedules) {
		try {
			const cancelled = await host.cancelSchedule(schedule.id);
			if (cancelled) cancelledScheduleIds.push(schedule.id);
			else failedScheduleIds.push(schedule.id);
		} catch {
			failedScheduleIds.push(schedule.id);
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
