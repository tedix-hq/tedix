/// <reference path="../../worker-configuration.d.ts" />
/**
 * Two-minute platform tick sweeps. Each function owns one independently
 * observable maintenance domain behind lazy imports.
 */

import { tediHost } from "../lib/platform-hosts";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/** Backlog size is measured on ticks in the first two minutes of each half hour. */
function graphProjectionBacklogDue(scheduledTime: number): boolean {
	return new Date(scheduledTime).getUTCMinutes() % 30 < 2;
}

/**
 * Start bounded projection drains. The graph database config (GRAPH_DB_URI,
 * GRAPH_DB_USER, GRAPH_DB_PASSWORD) is the switch: without it this reads
 * nothing from D1 and starts nothing.
 */
export async function dispatchGraphProjectionDrains(
	env: CloudflareEnv,
	event: ScheduledController,
): Promise<Record<string, number>> {
	const { getGraphDbSecrets } = await import("../integrations/graph-db/client");
	if (!getGraphDbSecrets(env)) return { configured: 0 };
	try {
		const { coreDb } = await import("@tedix/db/core-store/scope");
		const [
			{ listGraphProjectionOrganizations, measureGraphProjectionBacklog },
			{ getGraphProjectionCursor },
			{ listGraphProjectionCertificationOrganizations },
		] = await Promise.all([
			import("@tedix/db/queries/graph-projection/backlog"),
			import("@tedix/db/queries/graph-projection/lease-cursor"),
			import("@tedix/db/queries/graph-projection/readiness"),
		]);
		const {
			BACKLOG_DISPATCH_SLOTS,
			GRAPH_PROJECTION_FAILURE_COOLDOWN_MS,
			RECERTIFICATION_DISPATCH_SLOTS,
			createGraphProjectionDrainBatch,
			selectGraphProjectionDispatchOrganizations,
		} = await import("../services/graph-projection-scheduling");
		const db = coreDb(env);
		const measureBacklog = graphProjectionBacklogDue(event.scheduledTime);
		const [backlogOrgIds, staleCertificationOrgIds] = await Promise.all([
			listGraphProjectionOrganizations(
				db,
				// Measuring ticks discover more organizations than they dispatch,
				// so the backlog metric covers them too.
				measureBacklog ? 100 : BACKLOG_DISPATCH_SLOTS,
				{
					failedSince: new Date(
						event.scheduledTime - GRAPH_PROJECTION_FAILURE_COOLDOWN_MS,
					).toISOString(),
				},
			),
			listGraphProjectionCertificationOrganizations(
				db,
				new Date(event.scheduledTime - 5.75 * 60 * 60 * 1000).toISOString(),
				new Date(event.scheduledTime - 10 * 60 * 1000).toISOString(),
				RECERTIFICATION_DISPATCH_SLOTS,
			),
		]);
		const orgIds = selectGraphProjectionDispatchOrganizations({
			backlogOrganizationIds: backlogOrgIds,
			recertificationOrganizationIds: staleCertificationOrgIds,
		});
		const retryBucket = Math.floor(event.scheduledTime / (10 * 60_000));
		const cursorOrgIds = measureBacklog
			? [...new Set([...orgIds, ...backlogOrgIds])]
			: orgIds;
		const cursors = new Map(
			await Promise.all(
				cursorOrgIds.map(
					async (organizationId) =>
						[
							organizationId,
							await getGraphProjectionCursor(db, organizationId),
						] as const,
				),
			),
		);
		const candidates = orgIds.map((organizationId) => ({
			organizationId,
			cursor: cursors.get(organizationId) ?? 0,
		}));
		const admission = await createGraphProjectionDrainBatch(
			env.GRAPH_PROJECTION_DRAIN_WORKFLOW,
			candidates,
			retryBucket,
		);
		const metrics: Record<string, number> = {
			configured: 1,
			candidates: admission.candidates,
			started: admission.started,
			deduplicated: admission.deduplicated,
		};
		if (measureBacklog) {
			const backlog = await measureGraphProjectionBacklog(
				db,
				backlogOrgIds.map((organizationId) => ({
					organizationId,
					cursor: cursors.get(organizationId) ?? 0,
				})),
			);
			metrics.backlogOrganizations = backlog.organizations;
			metrics.backlogPending = backlog.pending;
			metrics.backlogCapped = backlog.capped;
			console.log(
				JSON.stringify({
					event: "graph.projection.backlog",
					organizations: backlog.organizations,
					pending: backlog.pending,
					capped: backlog.capped,
				}),
			);
		}
		if (admission.candidates > 0) {
			console.log(
				"[Scheduled] graph projection drains",
				JSON.stringify({
					candidates: admission.candidates,
					backlogCandidates: backlogOrgIds.length,
					recertificationCandidates: staleCertificationOrgIds.length,
					started: admission.started,
					deduplicated: admission.deduplicated,
				}),
			);
		}
		return metrics;
	} catch (error) {
		console.error(
			"[Scheduled] graph projection dispatch failed",
			safeExceptionTopology(error),
		);
		throw error;
	}
}

export async function dispatchDueSkillSchedulesTick(
	env: CloudflareEnv,
	event: ScheduledController,
): Promise<Record<string, number>> {
	try {
		const { dispatchDueSkillSchedules } =
			await import("../services/skill-scheduler");
		const scan = await dispatchDueSkillSchedules(env, event.scheduledTime);
		if (scan.due > 0 || scan.failed > 0) {
			console.log("[Scheduled] skill schedules", JSON.stringify(scan));
		}
		return {
			due: scan.due,
			dispatched: scan.dispatched,
			deduplicated: scan.deduplicated,
			failed: scan.failed,
			suppressed: scan.suppressed,
		};
	} catch (error) {
		console.error(
			"[Scheduled] skill schedule scan failed",
			safeExceptionTopology(error),
		);
		throw error;
	}
}

/** Workspace app triggers: schedules due in the last two minutes and finished skill runs. */
export async function dispatchDueAppTriggersTick(
	env: CloudflareEnv,
	event: ScheduledController,
): Promise<Record<string, number>> {
	const { dispatchDueAppTriggers } =
		await import("../services/os-app-trigger-dispatch");
	const { dispatchConnectionEvents } =
		await import("../services/os-connection-events");
	const [triggers, connectionEvents] = await Promise.allSettled([
		dispatchDueAppTriggers(env, event.scheduledTime),
		dispatchConnectionEvents(env, new Date(event.scheduledTime)),
	]);
	if (connectionEvents.status === "rejected") {
		console.error(
			"[Scheduled] connection event dispatch failed",
			safeExceptionTopology(connectionEvents.reason),
		);
	}
	if (triggers.status === "rejected") {
		console.error(
			"[Scheduled] app trigger scan failed",
			safeExceptionTopology(triggers.reason),
		);
		throw triggers.reason;
	}
	const scan = {
		...triggers.value,
		connectionEventsFailed: connectionEvents.status === "rejected" ? 1 : 0,
	};
	if (scan.ran > 0 || scan.failed > 0 || scan.connectionEventsFailed > 0)
		console.log("[Scheduled] app triggers", JSON.stringify(scan));
	// Rethrow after logging so the path receipt still records the failure.
	if (connectionEvents.status === "rejected") throw connectionEvents.reason;
	return scan;
}

/** A health probe that has not answered by then counts as unhealthy, so the tedi is woken. */
export const TEDI_HEALTH_PROBE_TIMEOUT_MS = 10_000;

async function probeTediHealth(
	tediSvc: CloudflareEnv["TEDI_SERVICE"],
	env: CloudflareEnv,
	slug: string,
): Promise<boolean> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<false>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve(false);
		}, TEDI_HEALTH_PROBE_TIMEOUT_MS);
	});
	const probe = (async () => {
		const res = await tediSvc.fetch(
			new Request(`https://${tediHost(env, slug)}/health`, {
				method: "GET",
				headers: {
					"X-Tedix-Host": tediHost(env, slug),
					"X-Service-Binding": "true",
				},
				signal: controller.signal,
			}),
		);
		if (res.status !== 200) return false;
		const body = (await res.json()) as { status?: string };
		return body?.status === "ok";
	})().catch(() => false);
	try {
		return await Promise.race([probe, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

export async function runAlwaysOnKeepalive(
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<void> {
	try {
		const { coreDb } = await import("@tedix/db/core-store/scope");
		const { getAlwaysOnTedis } =
			await import("@tedix/db/queries/tedi-runtime-leases");
		const db = coreDb(env);
		const alwaysOn = await getAlwaysOnTedis(db);
		const tediSvc = env.TEDI_SERVICE;
		if (alwaysOn.length > 0) {
			console.log(
				`[Scheduled] alwaysOn-keepalive: probing ${alwaysOn.length} tedis (${alwaysOn.map((t) => t.slug).join(",")})`,
			);
			// Each probe makes a runtime service-binding call bounded by TEDI_HEALTH_PROBE_TIMEOUT_MS.
			// Keep the full fleet from opening all of those calls at once.
			const probeBatchSize = 6;
			const unreachable: string[] = [];
			for (let offset = 0; offset < alwaysOn.length; offset += probeBatchSize) {
				const batch = alwaysOn.slice(offset, offset + probeBatchSize);
				const probes = await Promise.allSettled(
					batch.map(async (t) => ({
						slug: t.slug,
						healthy: await probeTediHealth(tediSvc, env, t.slug),
					})),
				);
				for (const probe of probes) {
					if (probe.status === "fulfilled" && !probe.value.healthy)
						unreachable.push(probe.value.slug);
				}
			}

			// Fire wake calls fire-and-forget via ctx.waitUntil. Wake takes ~25-30s
			// for cold boot (R2 mount + plugin runtime + gateway). The scheduled
			// handler's normal exit would cancel them at ~hundreds of ms, which is
			// what produced the `outcome: canceled, wallTimeMs: 683` in earlier
			// Workers Logs. waitUntil keeps the fetch alive up to the
			// scheduled-event budget (~6h) so each cold boot completes.
			for (const slug of unreachable) {
				ctx.waitUntil(
					tediSvc
						.fetch(
							new Request(
								`https://${tediHost(env, slug)}/api/admin/status/wake`,
								{
									method: "POST",
									headers: {
										"X-Tedix-Host": tediHost(env, slug),
										"X-Service-Binding": "true",
									},
								},
							),
						)
						.then(async (res) => {
							if (res.status === 200) {
								console.log(
									`[Scheduled] alwaysOn-keepalive: wake ${slug} → 200`,
								);
								return;
							}
							console.warn(
								`[Scheduled] alwaysOn-keepalive: wake ${slug} → ${res.status}`,
							);
						})
						.catch((err) =>
							console.warn(
								`[Scheduled] alwaysOn-keepalive: wake ${slug} failed`,
								safeExceptionTopology(err),
							),
						),
				);
			}

			if (unreachable.length > 0) {
				console.log(
					`[Scheduled] alwaysOn-keepalive: dispatching wake for ${unreachable.length}/${alwaysOn.length}: ${unreachable.join(",")}`,
				);
			}
		}
	} catch (err) {
		console.warn(
			`[Scheduled] alwaysOn-keepalive failed (non-fatal)`,
			safeExceptionTopology(err),
		);
	}
}

export async function sweepOrphanRunsTick(
	env: CloudflareEnv,
	dueIds?: string[],
): Promise<Record<string, number>> {
	try {
		const { coreDb } = await import("@tedix/db/core-store/scope");
		const { sweepOrphanRuns } =
			await import("../rpc/routers/cognitive-runtime/orphan-runs");
		const { propagateSweptChildFailureToHomeRun } =
			await import("../rpc/routers/kernel/run-store");
		const { cleanupOrphanWorkflows } =
			await import("./orphan-workflow-cleanup");
		const db = coreDb(env);
		// The Home-side writers only touch `context.db`; the scheduled tick has
		// no request, so a db-only context is the honest shape here.
		const homeContext = {
			db,
			env,
		} as unknown as import("../rpc/context").BaseContext;
		const result = await sweepOrphanRuns(db, {
			dueIds,
			limit: 100,
			// A dropped delegated child must not leave its parent Home run and
			// delegation receipt saying "Running" forever: drive the parent through
			// the existing failure path. Sealed-as-success children are left to the
			// read-path reconcile, which relays the child's completed result.
			onSealed: (sealed) =>
				sealed.terminalKind === "run.failed"
					? propagateSweptChildFailureToHomeRun(homeContext, {
							organizationId: sealed.candidate.organizationId,
							delegatedTediId: sealed.candidate.tediId,
							childRunId: sealed.candidate.runId,
							message: sealed.message,
							failedAt: sealed.sealedAt,
						})
					: Promise.resolve(false),
		});
		if (result.swept > 0 || result.errors.length > 0) {
			console.log(
				`[Scheduled] orphan-run sweep: swept=${result.swept} propagated=${result.propagatedRunIds.length} skipped=${result.skipped} errors=${result.errors.length} runIds=${result.sweptRunIds.slice(0, 10).join(",")}${result.sweptRunIds.length > 10 ? "…" : ""}`,
			);
			// The sweep returns error strings that may contain run payloads or SQL.
			// The count and bounded run IDs above provide the safe correlation.
		}
		return {
			swept: result.swept,
			skipped: result.skipped,
			errors: result.errors.length,
			...(dueIds ? {} : await cleanupOrphanWorkflows(db, env)),
		};
	} catch (err) {
		console.warn(
			`[Scheduled] orphan-run sweep failed (non-fatal)`,
			safeExceptionTopology(err),
		);
		throw err;
	}
}
