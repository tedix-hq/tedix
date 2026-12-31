import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { verifiedExternalAgent } from "./work-items-external-agent-session";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { readGadgetExecutionBody } from "../../services/os-gadget-execution-body-store";
import { env } from "cloudflare:workers";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { cutOverOsGadgetExecutionOutput } from "@tedix/db/queries/os-workspaces/execution-bodies";
import {
	getOsGadgetExecution,
	listOsGadgetExecutions,
} from "@tedix/db/queries/os-workspaces/executions";
import {
	archiveDetachedExecutionOutputs,
	exportExecution,
	requireExecution,
	settleExecutionFromRunEvidence,
} from "./os-workspace-execution-helpers";
import {
	executionWorkspaceRuntime,
	readWorkspaceExecutionOutput,
} from "./workspace-execution-output";
import { mapGadgetExecution } from "./workspace-mappers";
import { queryDb } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";
import { requireOrgId } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

export const executionsList = readOs.executions.list.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		await requireWorkspace(context, input.workspaceId);
		const rows = await listOsGadgetExecutions(
			queryDb(context),
			{ organizationId, gadgetId: input.gadgetId },
			{
				status: input.status,
				callId: input.callId,
				includeTraces: input.includeTraces,
				methods: input.methods,
				limit: input.limit + 1,
				offset: input.offset,
			},
		);
		// A gadget's receipts all pin the same workspace; a mismatched path
		// yields an empty page rather than leaking another workspace's rows.
		const scoped = rows.filter((row) => row.workspaceId === input.workspaceId);
		const truncated = scoped.length > input.limit;
		const settledPage = await Promise.all(
			scoped
				.slice(0, input.limit)
				.map(async (row) =>
					readWorkspaceExecutionOutput(
						context,
						await settleExecutionFromRunEvidence(context, row),
					),
				),
		);
		const items = settledPage.map((row) => mapGadgetExecution(context, row));
		const { methods } = input;
		return {
			items: methods
				? items.filter(({ input: call }) => {
						const method =
							call && typeof call === "object" && !Array.isArray(call)
								? call.method
								: undefined;
						return typeof method === "string" && methods.includes(method);
					})
				: items,
			truncated,
			nextOffset: truncated ? (input.offset ?? 0) + input.limit : null,
		};
	},
);

export const executionsCopyOutput = authorOs.executions.copyOutput.handler(
	async ({ input, context }) => {
		const execution = await readGadgetExecutionBody(
			await requireExecution(context, input),
			env.R2_BUCKET,
		);
		const agent = await verifiedExternalAgent(
			context,
			execution.organizationId,
		);
		if (!agent || agent.ownerBound) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A machine agent session is required",
			);
		}
		if (
			execution.status !== "completed" ||
			execution.runId !== null ||
			execution.workflowInstanceId !== null ||
			execution.runtimeEnvironment !== context.env.ENVIRONMENT ||
			execution.createdById === "workspace-app-host" ||
			!execution.completedAt ||
			(!execution.output && !execution.workspaceOutputSha256) ||
			!JSON.parse(execution.grantedCapabilities).includes("app.call")
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only settled direct app call outputs are eligible",
			);
		}

		const scope = {
			organizationId: execution.organizationId,
			workspaceId: execution.workspaceId,
		};
		const runtime = executionWorkspaceRuntime(context);
		if (
			input.cutover?.phase === "clear" &&
			!execution.bodyR2Key &&
			execution.workspaceOutputSha256 !== input.cutover.sha256
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Publish the verified workspace copy before clearing the shared output",
			);
		}
		if (
			execution.workspaceOutputSha256 &&
			(input.cutover === undefined ||
				execution.workspaceOutputSha256 === input.cutover.sha256)
		) {
			if (execution.output === null || input.cutover?.phase !== "clear") {
				const output = await runtime.readGadgetExecutionOutput(
					scope,
					execution.id,
					execution.workspaceOutputSha256,
				);
				return {
					executionId: execution.id,
					sha256: execution.workspaceOutputSha256,
					bytes: new TextEncoder().encode(output).byteLength,
				};
			}
		}
		if (execution.output === null)
			throw createError(ErrorCodes.CONFLICT, "Workspace output digest changed");
		const sha256 = await sha256Hex(execution.output);
		if (input.cutover && input.cutover.sha256 !== sha256) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Source output digest no longer matches",
			);
		}
		const readExistingCopy = async () => {
			const archived = await runtime.readGadgetExecutionOutput(
				scope,
				execution.id,
				sha256,
			);
			if (archived !== execution.output) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Workspace copy differs from the shared output",
				);
			}
			return {
				executionId: execution.id,
				sha256,
				bytes: new TextEncoder().encode(archived).byteLength,
			};
		};
		const copy = input.cutover
			? await readExistingCopy()
			: await runtime.copyGadgetExecutionOutput(
					scope,
					execution.id,
					execution.output,
				);
		if (
			copy.executionId !== execution.id ||
			copy.bytes !== new TextEncoder().encode(execution.output).byteLength ||
			copy.sha256 !== sha256
		) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Workspace output copy did not match the execution",
			);
		}
		// R2 already owns this immutable body; there is no inline output to clear.
		if (execution.bodyR2Key) return copy;
		if (input.cutover) {
			const updated = await cutOverOsGadgetExecutionOutput(
				queryDb(context),
				{
					...execution,
					output: execution.output,
					completedAt: execution.completedAt,
				},
				sha256,
				input.cutover.phase,
			);
			if (!updated)
				throw createError(
					ErrorCodes.CONFLICT,
					"Source changed while its workspace copy was verified",
				);
			return copy;
		}

		const current = await getOsGadgetExecution(queryDb(context), {
			organizationId: execution.organizationId,
			executionId: execution.id,
		});
		if (
			current?.status !== "completed" ||
			current.completedAt !== execution.completedAt ||
			current.output !== execution.output
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Source changed while its workspace copy was verified",
			);
		}
		return copy;
	},
);

export const archiveDetachedOutputs = authed.executions.archiveDetachedOutputs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Storage maintenance requires a verified machine agent",
			},
			"mcp:apps.admin",
		),
	)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const agent = await verifiedExternalAgent(context, organizationId);
		// The unified MCP surface prefixes the registered tool with its app namespace.
		if (
			!agent ||
			agent.ownerBound ||
			context.serviceBindingAuthorization?.toolId.split("__").at(-1) !==
				"archive_detached_os_gadget_execution_outputs"
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Detached output archiving requires a machine app-admin tool call",
			);
		}
		const db = queryDb(context);
		try {
			await getAuthoritativeWorkItemAttempt(db, {
				orgId: organizationId,
				workItemId: input.workItemId,
				attemptId: input.attemptId,
				executor: agent.executor,
				sessionId: agent.executor.sessionId,
				externalSessionKey: agent.externalSessionKey,
			});
		} catch (error) {
			if (
				!(error instanceof WorkFactoryError) ||
				error.code !== "STALE_ATTEMPT"
			)
				throw error;
			throw createError(
				ErrorCodes.CONFLICT,
				"Detached output archiving requires a current Work attempt",
			);
		}
		return archiveDetachedExecutionOutputs(
			context,
			db,
			organizationId,
			input.executionIds,
		);
	});

export const executionsGet = readOs.executions.get.handler(
	async ({ input, context }) => ({
		execution: mapGadgetExecution(
			context,
			await readWorkspaceExecutionOutput(
				context,
				await settleExecutionFromRunEvidence(
					context,
					await requireExecution(context, input),
				),
			),
		),
	}),
);

export const executionsExport = readOs.executions.export.handler(
	({ input, context }) => exportExecution(context, input),
);
