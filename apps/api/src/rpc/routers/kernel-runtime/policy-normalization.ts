import { implement } from "@orpc/server";
import { kernelRuntimeContract } from "@tedix/api-contract/contracts/kernel-runtime";
import { type HomeChildRunEvidence } from "@tedix/api-contract/schemas/kernel-child-runs";
import { type HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import { type HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import {
	type HomePlan,
	HomePlanSchema,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type {
	TediArtifact,
	TediRuntimeEvent,
	TediRuntimeRef,
} from "@tedix/api-contract/schemas/cognitive-runtime";
import type { TediMessageRole } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import type { TediArtifactRow } from "@tedix/db/queries/kernel-runtime-events/artifact-reads";
import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { withoutPrivateHomeRunCosts } from "../../orpc-authorization";
import { withAuth } from "../../orpc-forwarded-identity";
import {
	HOME_PLAN_ASSIGNMENT_SCOPE_INSTRUCTIONS,
	previewPlanContent,
} from "../kernel/plan-dispatch";
import { normalizeRuntime } from "../kernel/kernel-event-rows";
import {
	childRunStatusKey,
	errorMessage,
	isTerminalHomeRunStatus,
	nonNullRecord,
	numberFromPayload,
	shouldFailSoftHomeRunSetRead,
	stringFromPayload,
} from "../kernel/runtime-shared";

export const kernelRuntimeOs = implement(
	kernelRuntimeContract,
).$context<BaseContext>();

export const authed = kernelRuntimeOs
	.use(withAuth)
	.use(withoutPrivateHomeRunCosts);

/**
 * Whether the EXPLICIT (operator-picked) delegation requested an embodied
 * execution surface — shell, files, repo, a long-running process, or browser
 * automation. The kernel-planned `delegate_tedi` route derives this from the
 * route's `effortClass === "embodied"` (see `routeNeedsEmbodiedSurface` in
 * delegation-dispatch.ts); the explicit `delegateToTediId` path has NO route and
 * therefore NO effort budget, so the need half of the (needs × capability)
 * work-order decision has to be threaded in by the caller. Absent / non-true ⇒
 * NATIVE: a purely cognitive ask ("report git HEAD", a remote-MCP read, an
 * analysis) on an embodied tedi must stay on the Agent-runtime isolate Think
 * loop and NEVER cold-spawn a workstation. Reserve workstations for embodied
 * work by requiring an explicit truthy signal.
 *
 * Recognized signals on `input.metadata` (any one true ⇒ embodied):
 *  - `needsEmbodiedSurface: true`
 *  - `requireWorkstation: true`
 *  - `effortClass: "embodied"` (mirrors the kernel route vocabulary verbatim)
 */
export function explicitDelegationNeedsEmbodiedSurface(
	metadata: unknown,
): boolean {
	const record = nonNullRecord(metadata);
	if (!record) return false;
	if (record.needsEmbodiedSurface === true) return true;
	if (record.requireWorkstation === true) return true;
	if (record.effortClass === "embodied") return true;
	return false;
}

export function normalizeAttachmentContent(input: {
	content: string;
	mimeType: string;
	type: string;
}): string {
	if (input.type !== "audio") return input.content;
	if (
		input.content.startsWith("data:") ||
		input.content.startsWith("blob:") ||
		input.content.startsWith("http://") ||
		input.content.startsWith("https://")
	) {
		return input.content;
	}
	return `data:${input.mimeType};base64,${input.content}`;
}

export function normalizeMessageAttachments<
	T extends
		| Array<{
				content: string;
				mimeType: string;
				type: string;
		  }>
		| undefined,
>(attachments: T): T {
	if (!attachments) return attachments;
	return attachments.map((attachment) => ({
		...attachment,
		content: normalizeAttachmentContent(attachment),
	})) as T;
}

export type KernelCorrectionSignal = {
	action: "kernel.route_corrected";
	correctedAt: string;
	correctionSignal: string;
	operatorNote: string | null;
	priorRouteKind: string | null;
	priorRouterVersion: string | null;
	priorRunFound: boolean;
	priorRunId: string;
	priorRunStatus: string | null;
	source: "kernelRuntime.enqueueMessage";
};

export function correctionRunIdFromMetadata(
	metadata: Record<string, unknown>,
): string | null {
	return (
		stringFromPayload(metadata.correctionOf) ??
		stringFromPayload(nonNullRecord(metadata.correction)?.runId) ??
		null
	);
}

export async function buildKernelCorrectionSignal(
	context: BaseContext,
	input: {
		createdAt: string;
		metadata: Record<string, unknown>;
		organizationId: string;
	},
): Promise<KernelCorrectionSignal | null> {
	const priorRunId = correctionRunIdFromMetadata(input.metadata);
	if (!priorRunId) return null;
	const baseSignal: KernelCorrectionSignal = {
		action: "kernel.route_corrected" as const,
		correctedAt: input.createdAt,
		correctionSignal:
			stringFromPayload(input.metadata.correctionSignal) ??
			"explicit_caller_metadata",
		operatorNote:
			stringFromPayload(input.metadata.operatorNote) ??
			stringFromPayload(input.metadata.correctionNote) ??
			null,
		priorRouteKind: null,
		priorRouterVersion: null,
		priorRunFound: false,
		priorRunId,
		priorRunStatus: null,
		source: "kernelRuntime.enqueueMessage" as const,
	};
	try {
		const priorRun = await getKernelRuntimeRun(context.db, {
			id: priorRunId,
			organizationId: input.organizationId,
		});
		if (!priorRun) return baseSignal;
		const priorMetadata = nonNullRecord(priorRun.metadata) ?? {};
		const priorRoute = nonNullRecord(priorMetadata.kernelRoute) ?? {};
		return {
			...baseSignal,
			priorRouteKind: stringFromPayload(priorRoute.routeKind) ?? null,
			priorRouterVersion:
				stringFromPayload(priorMetadata.routerVersion) ??
				stringFromPayload(priorRoute.routerVersion) ??
				null,
			priorRunFound: true,
			priorRunStatus: priorRun.status,
		};
	} catch (error) {
		if (shouldFailSoftHomeRunSetRead(error)) {
			console.warn("[kernelRuntime] correction prior-run read failed", {
				error: errorMessage(error),
				priorRunId,
			});
			return baseSignal;
		}
		throw error;
	}
}

export function readKernelPlanFromRun(row: KernelRuntimeRun): HomePlan {
	const metadata = nonNullRecord(row.metadata);
	const parsed = HomePlanSchema.safeParse(metadata?.homePlan);
	if (!parsed.success) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Home run does not contain an approvable Home plan",
		);
	}
	return parsed.data;
}

export function kernelPlanWorkItemTitle(
	assignment: HomePlan["assignments"][number],
) {
	const prefix = assignment.ownerLabel.trim() || "Tedi";
	const objective = previewPlanContent(assignment.objective);
	return `${prefix}: ${objective}`;
}

export function kernelPlanWorkItemDescription(input: {
	assignment: HomePlan["assignments"][number];
	homeRunId: string;
	plan: HomePlan;
	sourceRequest?: string | null;
}) {
	const evidence = input.assignment.expectedEvidence
		.map((item) => `- ${item}`)
		.join("\n");
	const sourceRequest = input.sourceRequest ?? "";
	return [
		input.assignment.objective,
		"",
		HOME_PLAN_ASSIGNMENT_SCOPE_INSTRUCTIONS,
		...(sourceRequest
			? ["", "Original Home request (supporting context only):", sourceRequest]
			: []),
		"",
		"Expected evidence:",
		evidence || "- Result summary tied back to the Home request.",
		"",
		`Home plan: ${input.plan.id}`,
		`Home run: ${input.homeRunId}`,
	].join("\n");
}

export function readPayloadText(
	payload: Record<string, unknown> | undefined,
): string {
	return (
		stringFromPayload(payload?.content) ??
		stringFromPayload(payload?.text) ??
		stringFromPayload(nonNullRecord(payload?.message)?.content) ??
		""
	);
}

export function readPayloadAttachments(
	payload: Record<string, unknown> | undefined,
): HomeMessage["attachments"] {
	if (!Array.isArray(payload?.attachments)) return undefined;
	const attachments: NonNullable<HomeMessage["attachments"]> =
		payload.attachments.flatMap((attachment) => {
			const record = nonNullRecord(attachment);
			const content = stringFromPayload(record?.content);
			const durationMs = numberFromPayload(record?.durationMs);
			const fileName = stringFromPayload(record?.fileName);
			const mimeType = stringFromPayload(record?.mimeType);
			const size = numberFromPayload(record?.size);
			const type = stringFromPayload(record?.type);
			if (
				!content ||
				!fileName ||
				!mimeType ||
				(type !== "audio" && type !== "file" && type !== "image")
			) {
				return [];
			}
			return [
				{
					content: normalizeAttachmentContent({
						content,
						mimeType,
						type,
					}),
					...(durationMs && durationMs > 0
						? {
								durationMs,
							}
						: {}),
					fileName,
					mimeType,
					...(size !== undefined && size >= 0
						? {
								size,
							}
						: {}),
					type,
				},
			];
		});
	return attachments.length > 0 ? attachments : undefined;
}

export function readPayloadRole(
	payload: Record<string, unknown> | undefined,
	kind: string,
): TediMessageRole {
	const role = stringFromPayload(payload?.role);
	if (
		role === "system" ||
		role === "user" ||
		role === "assistant" ||
		role === "tool" ||
		role === "runtime"
	) {
		return role;
	}
	return kind === "message.received" ? "user" : "assistant";
}

export function normalizeChildRuntime(row: {
	runtimeBackend: string;
	runtimeExternalId?: string | null;
	runtimeExternalUrl?: string | null;
	runtimeMetadata?: Record<string, unknown> | null;
}): TediRuntimeRef {
	return {
		backend: row.runtimeBackend as TediRuntimeRef["backend"],
		externalId: row.runtimeExternalId ?? undefined,
		externalUrl: row.runtimeExternalUrl ?? undefined,
		metadata: nonNullRecord(row.runtimeMetadata),
	};
}

export function normalizeChildRuntimeEvent(
	row: TediRuntimeEventRow,
): TediRuntimeEvent {
	return {
		id: row.id,
		tediId: row.tediId,
		kind: row.kind,
		conversationId: row.conversationId ?? undefined,
		runId: row.runId ?? undefined,
		messageId: row.messageId ?? undefined,
		toolCallId: row.toolCallId ?? undefined,
		approvalRequestId: row.approvalRequestId ?? undefined,
		artifactId: row.artifactId ?? undefined,
		sequence: row.sequence ?? undefined,
		delta: row.delta ?? undefined,
		payload: nonNullRecord(row.payload),
		runtime: normalizeChildRuntime(row),
		createdAt: row.createdAt,
	};
}

export function normalizeChildArtifact(row: TediArtifactRow): TediArtifact {
	const privateRuntime = row.accessClassification === "runtime_private";
	return {
		id: row.id,
		tediId: row.tediId,
		conversationId: row.conversationId ?? undefined,
		runId: row.runId ?? undefined,
		messageId: row.messageId ?? undefined,
		kind: row.kind,
		name: row.name,
		mimeType: row.mimeType ?? null,
		uri: privateRuntime ? undefined : (row.uri ?? undefined),
		sizeBytes: row.sizeBytes ?? null,
		metadata: privateRuntime ? undefined : nonNullRecord(row.metadata),
		accessClassification: row.accessClassification,
		createdAt: row.createdAt,
	};
}

export function normalizeHomeMessage(
	row: KernelRuntimeEvent,
	completedRuns: Map<string, string>,
	childRunStatuses: Map<string, Record<string, unknown>> = new Map(),
	homeRunsById: Map<string, HomeRun> = new Map(),
): HomeMessage {
	const payload = nonNullRecord(row.payload);
	const homeRun = row.runId ? homeRunsById.get(row.runId) : undefined;
	const childRunStatus =
		row.delegatedTediId && row.childRunId
			? childRunStatuses.get(
					childRunStatusKey(row.delegatedTediId, row.childRunId),
				)
			: undefined;
	const metadataPayload = nonNullRecord(payload?.metadata);
	const homeRunMetadata = nonNullRecord(homeRun?.metadata);
	// When a run backs this message, defer to the run's classified terminal state
	// (itself produced via classifyHomeRunState in normalizeHomeRunRecord) so the
	// message surface can never disagree with the run surface on completed/pending.
	const runIsTerminal = homeRun
		? isTerminalHomeRunStatus(homeRun.status)
		: false;
	// ONE TURN, ONE STATUS. `homeRunMetadata` is the run surface's already
	// classified child-evidence block (`childRunStatus`/`childRunPreview`/
	// `childRunLatestEvent*`), and its producer deliberately refuses to read live
	// child evidence for a TERMINAL parent (`readChildRunStatusesForRunRows`
	// skips terminal rows) — a run the operator canceled stays canceled even if
	// the child it dispatched runs on and finishes afterwards.
	//
	// `childRunStatus` here is a SECOND, independent live read of that same child
	// (`readChildRunStatuses`) that has no such guard. Spreading it last used to
	// clobber the parent's terminal state, so a canceled turn rendered a
	// "Completed" delegation receipt directly above its own "The delegated tedi
	// assignment was canceled." completion prose (observed live). Apply the live
	// overlay only while the parent run is still non-terminal; once the parent is
	// terminal its persisted classification is authoritative for both surfaces.
	const liveChildRunStatus = runIsTerminal ? undefined : childRunStatus;
	const enrichedPayload = liveChildRunStatus
		? {
				...payload,
				metadata: {
					...metadataPayload,
					...homeRunMetadata,
					...liveChildRunStatus,
					progress: homeRun?.progress ?? homeRunMetadata?.progress,
				},
			}
		: homeRun
			? {
					...payload,
					metadata: {
						...metadataPayload,
						...homeRunMetadata,
						progress: homeRun.progress,
					},
				}
			: payload;
	const role = readPayloadRole(payload, row.kind);
	const completedAt = row.runId ? completedRuns.get(row.runId) : undefined;
	return {
		id: row.messageId ?? row.id,
		organizationId: row.organizationId,
		conversationId: row.conversationId,
		runId: row.runId ?? undefined,
		delegatedTediId: row.delegatedTediId ?? undefined,
		childRunId: row.childRunId ?? undefined,
		role,
		status:
			row.kind === "message.completed" || completedAt || runIsTerminal
				? "completed"
				: "pending",
		content: row.delta ?? readPayloadText(enrichedPayload),
		attachments: readPayloadAttachments(enrichedPayload),
		runtime: normalizeRuntime(row),
		createdAt: row.createdAt,
		startedAt: row.createdAt,
		completedAt:
			row.kind === "message.completed"
				? row.createdAt
				: (homeRun?.completedAt ?? completedAt),
		metadata: enrichedPayload,
	};
}

export function childRunControlForStatus(
	status: HomeChildRunEvidence["status"],
): HomeChildRunEvidence["control"] {
	switch (status) {
		case "partial":
		case "completed":
		case "failed":
		case "canceled":
			return {
				canStop: false,
				reason:
					"The delegated runtime owner has already published a terminal run event.",
				state: "terminal",
			};
		case "running":
		case "streaming":
		case "queued":
		case "requires_approval":
			return {
				canStop: true,
				reason:
					"The delegated runtime owner has not published a terminal event yet.",
				state: "stoppable",
			};
		default:
			return {
				canStop: false,
				reason:
					"The delegated runtime owner has not published control state yet.",
				state: "unknown",
			};
	}
}
