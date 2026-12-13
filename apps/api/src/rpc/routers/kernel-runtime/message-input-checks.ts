import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getKernelRuntimeRunOrganizationId } from "@tedix/db/queries/kernel-runtime-runs";
import { requireUnrestrictedModelEgress } from "../../../services/unrouted-model-egress";
import { createVoiceBilling } from "../../../services/voice-billing";
import { isLocalDemoProject } from "@tedix/auth/local-demo";
import { captureHomeKernelRequest } from "../../../kernel/request-home-source";
import { resolveHomeAttachments } from "./attachment-storage";
import { userHoldsPermission } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { ensureHomeConversationAccess } from "../kernel/run-store";
import { type VoiceSttEnv, resolveVoiceMessageContent } from "@tedix/voice/stt";
import { defaultHomeConversationIdForCaller } from "../kernel/conversation-origin";
import {
	nonNullRecord,
	nowIso,
	offsetIso,
	resolveOrganizationId,
} from "../kernel/runtime-shared";
import { unresolvedSkillReferences } from "../kernel/context-assembly";
import {
	activeTranscribeAudio,
	buildKernelCorrectionSignal,
	detectOperatorSlashCommand,
	normalizeMessageAttachments,
	operatorSlashCommandRefusal,
} from "./policy-normalization";
import type { EnqueueHomeMessageInputSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import type { BaseContext } from "../../context";

export type ParsedHomeMessageInput = ReturnType<
	typeof EnqueueHomeMessageInputSchema.parse
>;

export async function checkMessageInput(
	context: BaseContext,
	input: ParsedHomeMessageInput,
) {
	if (
		(input.delegateToTediId || input.executionPolicy !== "normal") &&
		context.authType === "user" &&
		!userHoldsPermission(context, "tedis:update")
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Worker dispatch and execution policy require tedis:update",
		);
	}
	if (
		input.delegateToTediId &&
		(context.env as CloudflareEnv & { TEDIX_LOCAL_DEMO_ENABLED?: string })
			.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
		isLocalDemoProject(context.env.DESCOPE_PROJECT_ID)
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This local installation does not run tedis. Send a Home message without delegateToTediId to draft or use local tools, or use Tedix Cloud for delegated worker tasks. Nothing was dispatched.",
		);
	}
	// Schema allows empty content so attachment-only sends (voice notes
	// record "" typed text) pass; a message still needs SOMETHING to act on.
	if (!input.content.trim() && !input.attachments?.length) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Message content or attachment required",
		);
	}
	// An operator slash command is a command the caller expected to RUN, not
	// prose for the planner. Routed as a message it becomes an objective and
	// mints a work item from the command text — which is how a `/retry <id>`
	// typed at the wrong surface created a bogus item titled after the
	// command (plus pasted terminal context) while the item it named stayed
	// blocked. Refuse it here so every text surface fails the same way
	// instead of each client registry drifting on its own.
	const operatorCommand = detectOperatorSlashCommand(input.content);
	if (operatorCommand) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			operatorSlashCommandRefusal(operatorCommand),
		);
	}
	const organizationId = resolveOrganizationId(context, input.organizationId);
	// An absent conversationId is caller-scoped, NOT the operator's durable
	// `home:main` thread — see defaultHomeConversationIdForCaller.
	const conversationId =
		input.conversationId ?? defaultHomeConversationIdForCaller(context);
	// The access check gates everything below; the independent reads it
	// guards start with it so they cost no extra round trip, and their
	// results are used only once access is granted.
	const access = ensureHomeConversationAccess(context, {
		conversationId,
		organizationId,
		required: "edit",
	});
	// The skill reference check starts alongside the access check so it
	// costs no extra round trip of wall time.
	const ingressContextReads = unresolvedSkillReferences(
		context.db,
		organizationId,
		input.content,
	);
	ingressContextReads.catch(() => undefined);
	await access;
	if (input.executionPolicy === "observe_only" && input.delegateToTediId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"observe_only turns cannot explicitly delegate",
		);
	}
	if (input.executionPolicy === "observe_only" && input.attachments?.length) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"observe_only turns cannot include attachments",
		);
	}
	const runId = input.idempotencyKey ?? crypto.randomUUID();
	// The key becomes a global run id. Later writes address the run by id
	// alone, so a key another organization's run already holds is refused.
	if (input.idempotencyKey) {
		const holder = await getKernelRuntimeRunOrganizationId(context.db, runId);
		if (holder && holder !== organizationId)
			throw createError(
				ErrorCodes.CONFLICT,
				"idempotencyKey is already in use; choose a different key",
			);
	}
	const kernelRequestId = await captureHomeKernelRequest(context, {
		organizationId,
		runId,
		conversationId,
		checks: input.requestAcceptanceChecks,
	});
	// A `/skill <slug>` reference that resolves to nothing would produce an
	// ordinary turn with a visible affordance that silently did nothing, and
	// bill an LLM call for it. Refuse HERE, after authorization, naming the
	// slug — the operator fixes a typo instead of wondering why the skill was
	// ignored. Reads nothing when the message references no skills.
	// (Planning re-checks the same predicate as the backstop for a skill
	// archived between this call and the turn; see the unresolved notice in
	// `serializeRetrievedSkills`.)
	const unresolvedSkills = await ingressContextReads;
	if (unresolvedSkills.length > 0) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`${unresolvedSkills.map((slug) => `"/skill ${slug}"`).join(", ")} did not resolve to a usable skill, so this message was NOT sent. A referenced skill must exist in this organization, be readable here (org-level and not private to one tedi), and be active, proven, or crystallized — a draft, stale, or archived skill cannot steer a turn. Remove the reference or correct the slug.`,
		);
	}
	const createdAt = nowIso();
	const assistantAt = offsetIso(createdAt, 1);
	const completedAt = offsetIso(createdAt, 2);
	return {
		organizationId,
		conversationId,
		runId,
		kernelRequestId,
		createdAt,
		assistantAt,
		completedAt,
	} as const;
}

export type MessageScope = Awaited<ReturnType<typeof checkMessageInput>>;

export async function prepareMessageInput(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{ organizationId, createdAt }: MessageScope,
) {
	const metadata: Record<string, unknown> = {
		...nonNullRecord(input.metadata),
	};
	// Only this route decides whether a person picked the tedi; see the
	// delegate dispatch below.
	delete metadata.pickedByPerson;
	const startOfferedWorkflow =
		context.authType !== "user" || userHoldsPermission(context, "tedis:update")
			? input.startOfferedWorkflow
			: undefined;
	if (input.attachments?.some((a) => a.type === "audio"))
		await requireUnrestrictedModelEgress(
			coreQueryDb(context.env),
			organizationId,
			"Speech transcription",
		);
	const { content: turnContent, voiceTranscript } =
		await resolveVoiceMessageContent({
			env: context.env as unknown as VoiceSttEnv,
			content: input.content,
			attachments: input.attachments,
			logContext: "kernelRuntime.enqueueMessage",
			transcribe: activeTranscribeAudio,
			gatewayMetadata: { orgId: organizationId, source: "voice-stt" },
			billing: input.attachments?.some((a) => a.type === "audio")
				? createVoiceBilling({
						env: context.env,
						organizationId,
						userId: context.authType === "user" ? context.user?.sub : undefined,
						source: "kernel",
					})
				: undefined,
		});
	const attachments = normalizeMessageAttachments(input.attachments);
	// Validate private handles before persisting a turn; bytes stay in R2.
	await resolveHomeAttachments(
		context.env.TEDI_R2_BUCKET,
		organizationId,
		attachments,
	);
	const turnMetadata = voiceTranscript
		? {
				...metadata,
				voiceTranscript,
			}
		: metadata;
	const kernelCorrection = await buildKernelCorrectionSignal(context, {
		createdAt,
		metadata,
		organizationId,
	});
	return {
		metadata,
		startOfferedWorkflow,
		turnContent,
		attachments,
		turnMetadata,
		kernelCorrection,
	} as const;
}

export type PreparedHomeMessage = Awaited<
	ReturnType<typeof prepareMessageInput>
>;
