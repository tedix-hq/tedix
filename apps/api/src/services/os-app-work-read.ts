import { call } from "@orpc/server";
import { AppRuntimeWorkReadSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import type { OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import type { WorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects";
import { listRepositoryPushObservations } from "@tedix/db/queries/repository-observer";
import { createOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";

import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { hasRequiredScope } from "../rpc/orpc-authorization";
import { excludedAgentReviewProjectId } from "./agent-review-access";
import { readWorkspaceWorkProgress } from "./os-app-work-progress";

const SHIP_LOOKBACK_MS = 7 * 86_400_000;

function workReadForbidden() {
	return createError(
		ErrorCodes.FORBIDDEN,
		"Work read is not permitted for this slot",
	);
}

/**
 * Read the Work data bound to a granted slot. The
 * app router has already checked the session, role and slot grant; this
 * checks the binding and the acting principal, then records the same
 * observation receipt a connection read records.
 */
export async function readWorkspaceAppWork(
	context: BaseContext,
	session: WorkspaceAppSession,
	resource: OsWorkspaceResourceRow,
	input: unknown,
) {
	const args = AppRuntimeWorkReadSchema.parse(input ?? {});
	if (
		resource.providerId !== "tedix" ||
		resource.status !== "active" ||
		resource.organizationId !== context.organizationId
	)
		throw workReadForbidden();

	let actor: { kind: OsCreatedByKind; id: string };
	if (context.authType === "user") {
		if (!context.user?.sub || !context.userRole) throw workReadForbidden();
		actor = { kind: "user", id: context.user.sub };
	} else {
		const { kind, id } = session.principal;
		if (
			(kind !== "external_agent" && kind !== "service" && kind !== "tedi") ||
			!hasRequiredScope(context, "mcp:work.read") ||
			resource.resourceType !== "project" ||
			resource.connectionScope !== "tenant" ||
			("view" in args && args.view !== "progress" && args.view !== "ship") ||
			(await excludedAgentReviewProjectId(context, resource.organizationId)) ===
				resource.providerResourceId
		)
			throw workReadForbidden();
		actor = { kind, id };
	}

	const result = await readWorkData(context, session, resource, args);
	await recordWorkRead(context, session, resource, actor, result.receipt);
	return JsonValueSchema.parse(result.data);
}

async function readWorkData(
	context: BaseContext,
	session: WorkspaceAppSession,
	resource: OsWorkspaceResourceRow,
	args: ReturnType<typeof AppRuntimeWorkReadSchema.parse>,
) {
	if ("view" in args && args.view === "attemptOutcomes") {
		if (
			resource.resourceType !== "organization" ||
			resource.connectionScope !== "tenant" ||
			resource.providerResourceId !== resource.organizationId ||
			session.principal.kind !== "user" ||
			session.principal.id !== context.user?.sub ||
			(context.userRole !== "owner" && context.userRole !== "admin")
		)
			throw workReadForbidden();
		const { getAttemptOutcomeSummaryProcedure } =
			await import("../rpc/routers/work-items/factory-projections");
		const data = await call(
			getAttemptOutcomeSummaryProcedure,
			{ limit: 1000 },
			{ context },
		);
		return {
			data,
			receipt: {
				toolId: "read_work_attempt_outcomes",
				output: { rows: data.rows.length },
			},
		};
	}
	if ("view" in args && args.view === "deployment") {
		const data = await readTedixDeployment(context.env);
		return {
			data,
			receipt: {
				toolId: "read_tedix_deployment",
				output: Object.fromEntries(
					data.surfaces.map(({ surface, sha }) => [surface, sha]),
				),
			},
		};
	}
	if ("view" in args && args.view === "runners") {
		const data = await readRunnerActivity(context);
		return {
			data,
			receipt: {
				toolId: "read_runner_activity",
				output: {
					lanes: data.lanes.length,
					hours: data.hours.length,
					machinesUnread: data.machinesUnread,
				},
			},
		};
	}
	if (
		resource.resourceType !== "project" ||
		(args.projectId !== undefined &&
			args.projectId !== resource.providerResourceId)
	)
		throw workReadForbidden();
	const project = await getProjectByIdForOrganization(
		context.db,
		resource.organizationId,
		resource.providerResourceId,
	);
	if (!project) throw workReadForbidden();
	const projectSummary = { id: project.id, name: project.name };
	let result;
	let receipt;
	if ("view" in args && args.view === "ship") {
		const readAt = new Date().toISOString();
		const pushes = await listRepositoryPushObservations(context.db, {
			orgId: resource.organizationId,
			projectId: project.id,
			since: new Date(Date.now() - SHIP_LOOKBACK_MS).toISOString(),
			limit: args.limit,
		});
		result = {
			project: projectSummary,
			readAt,
			pushes: pushes.map(
				({ id, createdAt, sha, evidenceUrl, shipResults }) => ({
					workItemId: id,
					pushedAt: createdAt,
					sha,
					evidenceUrl,
					shipResults,
				}),
			),
		};
		receipt = {
			toolId: "list_repository_ship_results",
			epicId: undefined,
			output: { pushes: pushes.length },
		};
	} else if ("view" in args && args.view === "areaSummary") {
		if (
			session.principal.kind !== "user" ||
			session.principal.id !== context.user?.sub
		)
			throw workReadForbidden();
		const { readWorkspaceAreaSummary } = await import("./os-app-area-summary");
		const summary = await readWorkspaceAreaSummary(context, project.id);
		result = { project: projectSummary, ...summary };
		receipt = {
			toolId: "read_work_area_summary",
			output: { ...summary.counts, decisions: summary.decisions.length },
		};
	} else if ("view" in args) {
		const progress = await readWorkspaceWorkProgress(
			context,
			project.id,
			args.epicId,
		);
		result = { project: projectSummary, ...progress };
		receipt = {
			toolId: "read_work_progress",
			epicId: args.epicId,
			output: progress.counts,
		};
	} else {
		const { listCliProjectionProcedure } =
			await import("../rpc/routers/work-items/creation-reads");
		const page = await call(
			listCliProjectionProcedure,
			{
				view: "board",
				projectId: project.id,
				limit: args.limit,
				offset: args.offset,
			},
			{ context },
		);
		result = {
			project: projectSummary,
			rows: page.data,
			pagination: page.pagination,
		};
		receipt = {
			toolId: "list_work_item_cli_rows",
			epicId: undefined,
			output: { rows: page.data.length, total: page.pagination.total },
		};
	}
	return { data: result, receipt };
}

const DEPLOYED_SHA = /^[a-f0-9]{40}$/;

/**
 * Read the commit each surface serves right now from its own version
 * endpoint: the API's build stamp, the OS `/version.json` and the MCP
 * `/health`. A surface that does not answer reports `sha: null`.
 */
async function readTedixDeployment(env: BaseContext["env"]) {
	const read = async (
		url: string | undefined,
		key: "sha" | "deployedSha",
		fetcher: Pick<Fetcher, "fetch"> = { fetch: (u, i) => fetch(u, i) },
	) => {
		if (!url) return null;
		try {
			// Workers rejects `redirect: "error"`; "manual" leaves a redirect
			// as a non-ok response, so it still reads as no answer.
			const response = await fetcher.fetch(url, {
				headers: { Accept: "application/json" },
				redirect: "manual",
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) return null;
			const sha = String(
				((await response.json()) as Record<string, unknown>)[key] ?? "",
			);
			return DEPLOYED_SHA.test(sha) ? sha : null;
		} catch {
			return null;
		}
	};
	const endpoint = (base: string | undefined, path: string) =>
		base ? new URL(path, base).href : undefined;
	const api = endpoint(env.API_URL, "/health");
	const os = endpoint(env.OS_URL, "/version.json");
	const mcp = endpoint(env.MCP_URL, "/health");
	const apiSha = String(env.GIT_SHA ?? "");
	const [osSha, mcpSha] = await Promise.all([
		read(os, "sha"),
		read(mcp, "deployedSha", env.MCP_SERVICE),
	]);
	return {
		readAt: new Date().toISOString(),
		surfaces: [
			{
				surface: "api",
				url: api ?? null,
				sha: DEPLOYED_SHA.test(apiSha) ? apiSha : null,
			},
			{ surface: "os", url: os ?? null, sha: osSha },
			{ surface: "mcp", url: mcp ?? null, sha: mcpSha },
		],
	};
}

const RUNNER_MACHINES_READ = 5;

/**
 * Summarize the runner lanes that reported recently and the admissions each
 * machine recorded per UTC hour. Work titles stay out: the app shows counts.
 */
async function readRunnerActivity(context: BaseContext) {
	const { listDispatcherHealthProcedure, listRunnerThroughput } =
		await import("../rpc/routers/dispatcher-health");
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

async function recordWorkRead(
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
