import { env } from "cloudflare:workers";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { getRunArtifact } from "@tedix/db/queries/artifact-reads";
import { cutOverOsGadgetExecutionOutput } from "@tedix/db/queries/os-workspaces/execution-bodies";
import { settleOsGadgetExecutionFromRun } from "@tedix/db/queries/os-workspaces/execution-dispatch";
import { getOsGadgetExecution } from "@tedix/db/queries/os-workspaces/executions";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { SkillRunRuntimeEnvironment } from "@tedix/db/queries/skill-runs/shared";
import type { OsGadgetExecutionRow } from "@tedix/db/schema/os-gadget-executions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { exportWithoutBillingFigures } from "../../lib/skill-export-billing-figures";
import {
	extractMediaBytes,
	MAX_GADGET_EXPORT_ARTIFACT_BYTES,
	MAX_GADGET_EXPORT_DECODED_BYTES,
	signMediaUrl,
} from "../../lib/skill-media-url";
import { untrustedContentBaseUrl } from "../../lib/untrusted-origin";
import { readGadgetExecutionBody } from "../../services/os-gadget-execution-body-store";
import { callerReceivesBillingFigures } from "../orpc-authorization";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { executionWorkspaceRuntime } from "./workspace-execution-output";
import { requireWorkspace } from "./workspace-guards";
import { queryDb } from "./workspace-request-context";

/**
 * Fetch a receipt org-scoped and pin it to the gadget/workspace named in the
 * path. Receipts are audit evidence that survives gadget deletion, so this
 * deliberately verifies against the receipt row instead of requiring the
 * gadget to still exist.
 */
export async function requireExecution(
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
export async function settleExecutionFromRunEvidence(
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
	if (
		!run ||
		run.status === "queued" ||
		run.status === "skipped" ||
		run.status === row.status
	)
		return row;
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

export async function archiveDetachedExecutionOutputs(
	context: BaseContext,
	db: ReturnType<typeof queryDb>,
	organizationId: string,
	executionIds: readonly string[],
) {
	const runtime = executionWorkspaceRuntime(context);
	const verifiedExecutionIds: string[] = [];
	for (const executionId of new Set(executionIds)) {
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
}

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
export async function exportExecution(
	context: BaseContext,
	input: {
		workspaceId: string;
		gadgetId: string;
		executionId: string;
		exportId: string;
	},
) {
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
	const manifest = OsGadgetManifestSchema.parse(JSON.parse(revision.manifest));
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
	const includeBillingFigures = callerReceivesBillingFigures(context);
	const bytes = includeBillingFigures
		? media.bytes
		: (exportWithoutBillingFigures(media.bytes) ?? media.bytes);
	const signed = await signMediaUrl({
		baseUrl: untrustedContentBaseUrl(context.env, context.env.API_URL),
		secret: context.env.SECRETS_MASTER_KEY,
		runId: row.runId,
		path: descriptor.artifactPath,
		downloadName: fileName,
		includeBillingFigures,
		nowMs: Date.now(),
		ttlSeconds: 300,
	});
	return {
		descriptor,
		fileName,
		sizeBytes: bytes.byteLength,
		url: signed.url,
		urlExpiresAt: signed.expiresAt,
	};
}
