import { listLiveWorkAttemptHolders } from "@tedix/db/queries/work-items/attempt-reads";
import { readWorkMapSnapshot } from "@tedix/db/queries/work-items/map";
import { readWorkProgress } from "@tedix/db/queries/work-items/progress";
import type { DbQueryClient } from "@tedix/db/query-client";
import { requireOrgId } from "../rpc/org-scope";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { excludedAgentReviewProjectId } from "./agent-review-access";
import { buildWorkMap } from "./work-map";

const STUCK = new Set(["stalled", "held", "waiting_for_approval"]);
const WAVE_PREFIX = /^wave\s+\d+[a-z0-9]*\b/i;
const waveOrder = new Intl.Collator("en", {
	numeric: true,
	sensitivity: "base",
});

export async function readWorkspaceWorkProgress(
	context: BaseContext,
	projectId: string,
	epicId?: string,
) {
	const orgId = requireOrgId(context);
	const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
	if (excludeProjectId === projectId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Work read is not permitted for this slot",
		);
	return computeWorkProgress(context.db, {
		orgId,
		projectId,
		epicId,
		excludeProjectId,
	});
}

/** The progress read without a request context, for the trigger scan. */
export async function computeWorkProgress(
	db: DbQueryClient,
	{
		orgId,
		projectId,
		epicId,
		excludeProjectId,
	}: {
		orgId: string;
		projectId: string;
		epicId?: string;
		excludeProjectId?: string;
	},
) {
	const now = Date.now();
	const readAt = new Date(now).toISOString();
	const progressRead = readWorkProgress(db, { orgId, projectId, epicId });
	const [progress, snapshot, active] = await Promise.all([
		progressRead,
		readWorkMapSnapshot(db, {
			orgId,
			now: readAt,
			excludeProjectId,
			preferProjectId: projectId,
		}),
		// Naming the items keeps the count exact: the org-wide read stops at the
		// newest 200 live Attempts.
		progressRead.then((read) =>
			listLiveWorkAttemptHolders(db, {
				orgId,
				workItemIds: read?.openItems.map((item) => item.id) ?? [],
			}),
		),
	]);
	if (!progress)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Epic is unavailable in this project",
		);

	const map = buildWorkMap(snapshot, {
		organizationId: orgId,
		now,
		stalledAfterHours: 12,
	});
	const byId = new Map(map.items.map((row) => [row.id, row]));
	// The dispatcher marks an item blocked once its automatic retry also failed.
	const retryFailedIds = new Set(
		snapshot.items
			.filter((row) => row.laneState === "blocked")
			.map((row) => row.id),
	);
	const blockedIds = new Set(progress.blockers.map((edge) => edge.blockedId));
	const counts = {
		total: progress.totals.reduce((total, row) => total + row.count, 0),
		open: progress.openItems.length,
		moving: 0,
		stuck: 0,
		landedUnverified: 0,
		waitingOnPerson: 0,
		retryFailed: 0,
	};
	let signalCoverage = 0;
	const exceptions = [];
	for (const item of progress.openItems) {
		const mapped = byId.get(item.id);
		if (mapped) signalCoverage++;
		const signalKinds = mapped?.signals.map((signal) => signal.kind) ?? [];
		const waitingOnPerson = signalKinds.includes("waiting_on_person");
		const retryFailed = retryFailedIds.has(item.id);
		const stuck =
			blockedIds.has(item.id) || signalKinds.some((kind) => STUCK.has(kind));
		if (active.has(item.id)) counts.moving++;
		if (stuck) counts.stuck++;
		if (item.landedUnverified) counts.landedUnverified++;
		if (waitingOnPerson) counts.waitingOnPerson++;
		if (retryFailed) counts.retryFailed++;
		if (waitingOnPerson || stuck || retryFailed || item.landedUnverified)
			exceptions.push({
				id: item.id,
				title: item.title,
				signalKinds: [
					...new Set(
						signalKinds.filter(
							(kind) => STUCK.has(kind) || kind === "waiting_on_person",
						),
					),
				],
				landedUnverified: Boolean(item.landedUnverified),
				states: [
					...(stuck ? ["stuck" as const] : []),
					...(waitingOnPerson ? ["needs_you" as const] : []),
					...(item.landedUnverified ? ["landed_unchecked" as const] : []),
				],
				retryFailed,
				interactionId:
					mapped?.signals.find(
						(signal) =>
							signal.kind === "waiting_on_person" && signal.interactionId,
					)?.interactionId ?? null,
			});
	}

	const waves = progress.waves
		.filter((wave) => WAVE_PREFIX.test(wave.title))
		.sort(
			(a, b) => waveOrder.compare(a.title, b.title) || a.id.localeCompare(b.id),
		);

	return {
		epic: progress.epic ?? null,
		readAt,
		counts,
		signalCoverage,
		exceptions,
		blockers: progress.blockers,
		waves,
	};
}
