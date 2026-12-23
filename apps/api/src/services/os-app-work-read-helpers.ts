import { call } from "@orpc/server";
import type { OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import type { WorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { createOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import type { BaseContext } from "../rpc/orpc";

const RUNNER_MACHINES_READ = 5;

/**
 * Summarize the runner lanes that reported recently and the admissions each
 * machine recorded per UTC hour. Work titles stay out: the app shows counts.
 */
export async function readRunnerActivity(context: BaseContext) {
	const { listDispatcherHealthProcedure } =
		await import("../rpc/routers/dispatcher-health");
	const { listRunnerThroughput } =
		await import("../rpc/routers/runner-throughput");
	const health = await call(listDispatcherHealthProcedure, undefined, {
		context,
	});
	const lanes = health.data
		.filter(
			({ stale, duty, executor }) =>
				!stale && duty?.kind === "service" && executor !== "supervisor",
		)
		.map(({ executor, lane, machineName, running, lastAdmissionAt, duty }) => ({
			executor,
			lane,
			machineName: machineName ?? null,
			running,
			inFlight: duty?.activity?.currentCount ?? 0,
			lastAdmissionAt,
		}));
	const machines = [
		...new Set(lanes.flatMap(({ machineName }) => machineName ?? [])),
	];
	const reads = await Promise.all(
		machines.slice(0, RUNNER_MACHINES_READ).map((machineName) =>
			call(listRunnerThroughput, { machineName, hours: 2 }, { context })
				.then(({ hours }) => hours)
				.catch(() => null),
		),
	);
	const byHour = new Map<
		string,
		{ admitted: number; completed: number; failed: number }
	>();
	for (const hour of reads.flatMap((hours) => hours ?? [])) {
		const total = byHour.get(hour.hourStartedAt) ?? {
			admitted: 0,
			completed: 0,
			failed: 0,
		};
		total.admitted += hour.events.admitted ?? 0;
		total.completed += hour.events.completed ?? 0;
		total.failed += hour.events["run-failed"] ?? 0;
		byHour.set(hour.hourStartedAt, total);
	}
	return {
		readAt: health.reportedAt,
		lanes,
		hours: [...byHour]
			.map(([hourStartedAt, counts]) => ({ hourStartedAt, ...counts }))
			.sort((a, b) => b.hourStartedAt.localeCompare(a.hourStartedAt)),
		machinesUnread:
			Math.max(0, machines.length - RUNNER_MACHINES_READ) +
			reads.filter((hours) => hours === null).length,
	};
}

export async function recordWorkRead(
	context: BaseContext,
	session: WorkspaceAppSession,
	resource: OsWorkspaceResourceRow,
	actor: { kind: OsCreatedByKind; id: string },
	receipt: { toolId: string; epicId?: string; output: unknown },
) {
	await createOsGadgetExecution(coreQueryDb(context.env), {
		id: crypto.randomUUID(),
		organizationId: resource.organizationId,
		workspaceId: resource.workspaceId,
		gadgetId: session.gadgetId,
		revisionId: session.revisionId,
		revision: session.revision,
		status: "completed",
		completedAt: new Date().toISOString(),
		input: JSON.stringify({
			kind: "connection_observation",
			appSlug: "tedix-work",
			toolId: receipt.toolId,
			epicId: receipt.epicId,
			slot: resource.slot,
			providerId: resource.providerId,
			resourceType: resource.resourceType,
			providerResourceId: resource.providerResourceId,
			resourceName: resource.name,
			account: "organization",
			...(actor.kind === "user"
				? {
						actingUserId: actor.id,
						checkEachPersonsAccess: true,
						ownAccess: "own_account",
					}
				: {}),
			mode: "enforce",
			wouldDeny: false,
			containsRestrictedData: false,
		}),
		output: JSON.stringify(receipt.output),
		grantedCapabilities: JSON.stringify(["work.read"]),
		policyDecision: JSON.stringify({
			allowed: true,
			reasons: [
				"connection_observation",
				actor.kind === "user" ? "own_access:own_account" : "mcp:work.read",
			],
		}),
		createdByKind: actor.kind,
		createdById: actor.id,
		runtimeEnvironment: context.env.ENVIRONMENT,
	});
}
