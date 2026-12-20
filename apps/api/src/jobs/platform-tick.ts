/// <reference path="../../worker-configuration.d.ts" />
/**
 * Two-minute platform tick sweeps. Each function owns one independently
 * observable maintenance domain behind lazy imports.
 */

import { tediHost } from "../lib/platform-hosts";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

export {
	dispatchDueAppTriggersTick,
	dispatchDueSkillSchedulesTick,
	dispatchGraphProjectionDrains,
} from "./platform-tick-steps";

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
