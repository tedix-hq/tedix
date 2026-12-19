import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { verifiedExternalAgent } from "./work-items-principal";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { readGadgetExecutionBody } from "../../services/os-gadget-execution-body-store";
import { env } from "cloudflare:workers";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { getRunArtifact } from "@tedix/db/queries/artifact-reads";
import {
	cutOverOsGadgetExecutionOutput,
	getOsGadgetExecution,
	listOsGadgetExecutions,
	settleOsGadgetExecutionFromRun,
} from "@tedix/db/queries/os-workspaces/executions";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { type SkillRunRuntimeEnvironment } from "@tedix/db/queries/skill-runs/shared";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import type { OsGadgetExecutionRow } from "@tedix/db/schema/os-gadget-executions";
import { extractMediaBytes, signMediaUrl } from "../../lib/skill-media-url";
import { untrustedContentBaseUrl } from "../../lib/untrusted-origin";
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

/**
 * Fetch a receipt org-scoped and pin it to the gadget/workspace named in the
 * path. Receipts are audit evidence that survives gadget deletion, so this
 * deliberately verifies against the receipt row instead of requiring the
 * gadget to still exist.
 */
async function requireExecution(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string; executionId: string },
): Promise<OsGadgetExecutionRow> {
	const organizationId = requireOrgId(context);
	const execution = await getOsGadgetExecution(queryDb(context), {
		organizationId,
		executionId: input.executionId,
	});
	if (
		!execution ||
		execution.gadgetId !== input.gadgetId ||
		execution.workspaceId !== input.workspaceId
	) {
		throw createError(ErrorCodes.NOT_FOUND, "OS app execution not found");
	}
	await requireWorkspace(context, input.workspaceId);
	return execution;
}

const RUN_SETTLEABLE_RECEIPT_STATUSES = new Set([
	"queued",
	"running",
	"paused",
]);

const SKILL_RUN_ENVIRONMENTS: ReadonlySet<string> = new Set([
	"development",
	"staging",
	"production",
]);

/**
 * Settle a dispatched receipt from run evidence at read time. The runtime owns
 * the run; the receipt is its audit projection, and the edge stays stateless —
 * no callback or reconciler holds the pair in sync, so every read of a
 * non-terminal run-linked receipt resolves the run and folds terminal evidence
 * (output, error, costs, epoch) into the receipt exactly once. Terminal
 * receipts are immutable and skip the run read entirely.
 */
async function settleExecutionFromRunEvidence(
	context: BaseContext,
	row: OsGadgetExecutionRow,
): Promise<OsGadgetExecutionRow> {
	if (!row.runId || !RUN_SETTLEABLE_RECEIPT_STATUSES.has(row.status)) {
		return row;
	}
	const environment = row.runtimeEnvironment ?? context.env.ENVIRONMENT;
	if (!environment || !SKILL_RUN_ENVIRONMENTS.has(environment)) return row;
	const run = await getSkillRun(
		context.db,
		row.runId,
		row.organizationId,
		environment as SkillRunRuntimeEnvironment,
	);
	if (!run || run.status === "queued" || run.status === row.status) return row;
	const terminal =
		run.status === "completed" ||
		run.status === "failed" ||
		run.status === "canceled";
	const settled = await settleOsGadgetExecutionFromRun(queryDb(context), {
		organizationId: row.organizationId,
		runId: row.runId,
		status: run.status,
		...(terminal
			? {
					output:
						run.result === null || run.result === undefined
							? null
							: JSON.stringify(run.result),
					error: run.error ?? null,
					costs:
						run.costSummary == null ? null : JSON.stringify(run.costSummary),
				}
			: {}),
		executionEpoch: run.executionEpoch,
	});
	return settled.find((candidate) => candidate.id === row.id) ?? row;
}

type ExecutionWorkspaceScope = Pick<
	OsGadgetExecutionRow,
	"organizationId" | "workspaceId"
>;

function executionWorkspaceRuntime(context: BaseContext) {
	const { WORKSPACE_RUNTIME: runtime } = context.env as unknown as {
		WORKSPACE_RUNTIME?: {
			archiveDetachedGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				output: string | null,
				sha256: string,
			): Promise<string>;
			copyGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				output: string,
			): Promise<{ executionId: string; sha256: string; bytes: number }>;
			readGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				sha256: string,
			): Promise<string>;
		};
	};
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace storage is unavailable",
		);
	return runtime;
}

export async function readWorkspaceExecutionOutput(
	context: BaseContext,
	row: OsGadgetExecutionRow,
) {
	row = await readGadgetExecutionBody(row, env.R2_BUCKET);
	if (!row.workspaceOutputSha256) return row;
	const output = await executionWorkspaceRuntime(
		context,
	).readGadgetExecutionOutput(
		{
			organizationId: row.organizationId,
			workspaceId: row.workspaceId,
		},
		row.id,
		row.workspaceOutputSha256,
	);
	return { ...row, output };
}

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
		return {
			items: settledPage.map(mapGadgetExecution),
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
		const runtime = executionWorkspaceRuntime(context);
		const verifiedExecutionIds: string[] = [];
		for (const executionId of new Set(input.executionIds)) {
			let row = await getOsGadgetExecution(db, {
				organizationId,
				executionId,
			});
			if (!row)
				throw createError(ErrorCodes.NOT_FOUND, "OS app execution not found");
			if (
				!row.completedAt ||
				row.status !== "completed" ||
				row.runId !== null ||
				row.workflowInstanceId !== null ||
				row.createdById === "workspace-app-host" ||
				row.runtimeEnvironment !== context.env.ENVIRONMENT ||
				!JSON.parse(row.grantedCapabilities).includes("app.call")
			) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Only settled direct app calls in this environment are eligible",
				);
			}
			const scope = { organizationId, workspaceId: row.workspaceId };
			const workspace = await getOsWorkspace(db, scope);
			if (
				workspace &&
				(workspace.status !== "archived" || workspace.visibility !== "private")
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Execution still has an ordinary workspace destination",
				);
			}
			const completedAt = row.completedAt;
			row = await readGadgetExecutionBody(row, env.R2_BUCKET);
			const digest =
				row.output === null
					? row.workspaceOutputSha256
					: await sha256Hex(row.output);
			if (
				!digest ||
				row.output === "" ||
				(row.workspaceOutputSha256 && row.workspaceOutputSha256 !== digest)
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Execution has no verifiable output version",
				);
			}
			if (
				(await runtime.archiveDetachedGadgetExecutionOutput(
					scope,
					executionId,
					row.output,
					digest,
				)) !== digest
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Archive did not verify the execution output version",
				);
			}
			if (
				row.output !== null &&
				!row.bodyR2Key &&
				!(await cutOverOsGadgetExecutionOutput(
					db,
					{ ...row, output: row.output, completedAt },
					digest,
					"archiveDetached",
				))
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"The execution or its workspace changed during archiving",
				);
			}
			verifiedExecutionIds.push(executionId);
		}
		return { verifiedExecutionIds };
	});

export const executionsGet = readOs.executions.get.handler(
	async ({ input, context }) => ({
		execution: mapGadgetExecution(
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

const MAX_GADGET_EXPORT_ARTIFACT_BYTES = 35 * 1024 * 1024;
const MAX_GADGET_EXPORT_DECODED_BYTES = 25 * 1024 * 1024;

function gadgetExportFileName(
	gadgetName: string,
	executionId: string,
	extension: string,
): string {
	const stem = gadgetName
		.normalize("NFKD")
		.replace(/[^A-Za-z0-9._ -]+/g, "-")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[ ._-]+|[ ._-]+$/g, "")
		.slice(0, 100);
	return `${stem || "gadget-export"}-${executionId.slice(0, 8)}.${extension}`;
}

/**
 * Mint one explicit download capability from an immutable execution receipt.
 *
 * The URL is intentionally unavailable for source-derived runs: the artifact
 * origin is bearer-only and cannot repeat the viewer-time provider checks in a
 * resource access envelope. An empty, valid envelope is therefore a hard gate,
 * not a caller-supplied "safe" flag in the Gadget manifest.
 */
export const executionsExport = readOs.executions.export.handler(
	async ({ input, context }) => {
		const row = await settleExecutionFromRunEvidence(
			context,
			await requireExecution(context, input),
		);
		if (row.status !== "completed" || !row.runId || !row.revisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a completed, run-backed app execution can be exported",
			);
		}

		let envelopeValue: unknown = null;
		try {
			envelopeValue = row.resourceAccessEnvelope
				? JSON.parse(row.resourceAccessEnvelope)
				: null;
		} catch {
			// Malformed historical provenance is unverifiable and fails closed below.
		}
		const envelope = OsDerivedAccessEnvelopeSchema.safeParse(envelopeValue);
		if (!envelope.success) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The execution has no valid resource access envelope, so export is unavailable",
			);
		}
		if (envelope.data.sources.length > 0) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Source-derived app bytes cannot be downgraded to a bearer download URL",
			);
		}

		const revision = await getOsGadgetRevision(queryDb(context), {
			organizationId: row.organizationId,
			revisionId: row.revisionId,
		});
		if (!revision || revision.gadgetId !== row.gadgetId) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"The app revision pinned by this execution is unavailable",
			);
		}
		const manifest = OsGadgetManifestSchema.parse(
			JSON.parse(revision.manifest),
		);
		const descriptor = manifest.exports?.find(
			(candidate) => candidate.id === input.exportId,
		);
		if (!descriptor) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This execution revision did not declare the requested export",
			);
		}

		const artifact = await getRunArtifact(
			context.db,
			{ organizationId: row.organizationId },
			row.runId,
			descriptor.artifactPath,
		);
		if (!artifact || artifact.outcome !== "success") {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"The declared export artifact is not available from this run",
			);
		}
		if (artifact.sizeBytes > MAX_GADGET_EXPORT_ARTIFACT_BYTES) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The declared export artifact exceeds the supported download size",
			);
		}
		let content = artifact.contentInline;
		if (content === null && artifact.contentR2Key) {
			const stored = await context.env.SKILL_ARTIFACTS?.get(
				artifact.contentR2Key,
			);
			if (stored && stored.size > MAX_GADGET_EXPORT_ARTIFACT_BYTES) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The declared export artifact exceeds the supported download size",
				);
			}
			content = stored ? await stored.text() : null;
		}
		if (content === null) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"The declared export artifact body is unavailable",
			);
		}
		const media = content ? extractMediaBytes(content) : null;
		if (
			!media ||
			media.mimeType.toLowerCase() !== descriptor.mimeType.toLowerCase()
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The declared export artifact does not contain bytes with the manifest media type",
			);
		}
		if (media.bytes.byteLength > MAX_GADGET_EXPORT_DECODED_BYTES) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The decoded export exceeds the supported download size",
			);
		}

		const gadget = await getOsGadget(queryDb(context), {
			organizationId: row.organizationId,
			gadgetId: row.gadgetId,
		});
		const fileName = gadgetExportFileName(
			gadget?.name ?? "gadget-export",
			row.id,
			descriptor.extension,
		);
		const signed = await signMediaUrl({
			baseUrl: untrustedContentBaseUrl(context.env, context.env.API_URL),
			secret: context.env.SECRETS_MASTER_KEY,
			runId: row.runId,
			path: descriptor.artifactPath,
			downloadName: fileName,
			nowMs: Date.now(),
			ttlSeconds: 300,
		});
		return {
			descriptor,
			fileName,
			sizeBytes: media.bytes.byteLength,
			url: signed.url,
			urlExpiresAt: signed.expiresAt,
		};
	},
);
