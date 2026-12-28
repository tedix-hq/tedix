import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { actingMemberSubject } from "../../../services/acting-member";
import { admitPersonalRequest } from "../../../services/personal-request-authority";
import { createVoiceBilling } from "../../../services/voice-billing";
import type { BaseContext } from "../../context";
import { ErrorCodes, createError } from "../../orpc";
import {
	ProvisioningHttpError,
	getAgentDiagnostics,
	injectAgentMessage,
} from "@tedix/provisioning";
import type { RunTerminalReason } from "@tedix/api-contract/schemas/cognitive-runtime-terminal";
import type {
	EnqueueMessageInput,
	EnqueueMessageOutput,
} from "@tedix/api-contract/schemas/cognitive-runtime-inputs";
import { ExecutionRequirementSchema } from "@tedix/api-contract/schemas/execution-requirement";
import { declaredCloudPushRefusal } from "@tedix/api-contract/utils/cloud-push";
import {
	type VoiceSttEnv,
	resolveVoiceMessageContent,
	transcribeAudioAttachment,
} from "@tedix/voice/stt";
import { getProvisioningConfig } from "../tedis/helpers";
import {
	preserveChatDispatchRunId,
	updateChatDispatchRunId,
	upsertChatDispatchIdempotency,
} from "@tedix/db/queries/chat-dispatch";
import { isPostgresDisconnect } from "@tedix/db/utils/query-failure";
import { predictAgentRunId } from "../kernel/runtime-shared";
import {
	recordTediSubmissionStarted,
	settleTediSubmission,
} from "../../../kernel/runtime-submission-bridge";
import {
	healthForIsolateTedi,
	insertRuntimeEvent,
	nowIso,
	requireTediAccess,
} from "./events-policy";
import {
	nonNullRecord,
	normalizeMessageAttachments,
	normalizeTediConversationId,
} from "./runtime-event-normalize";

export async function validateEnqueueMessage(
	context: BaseContext,
	input: EnqueueMessageInput,
) {
	// Schema allows empty content so attachment-only sends (voice notes
	// record "" typed text) pass; a message still needs SOMETHING to act on.
	if (!input.content.trim() && !input.attachments?.length) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Message content or attachment required",
		);
	}
	const tedi = await requireTediAccess(context, input.tediId);
	const provConfig = getProvisioningConfig(tedi, context.env);
	if (!provConfig) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Tedi runtime route is not configured",
		);
	}
	return { tedi, provConfig };
}

export async function dispatchEnqueueMessage(
	context: BaseContext,
	input: EnqueueMessageInput,
	{ tedi, provConfig }: Awaited<ReturnType<typeof validateEnqueueMessage>>,
): Promise<EnqueueMessageOutput> {
	// Time since this hand-over started, per step.
	const stepsStartedAtMs = Date.now();
	const steps: Record<string, number> = {};
	const markStep = (step: string) => {
		steps[step] = Date.now() - stepsStartedAtMs;
	};
	const createdAt = nowIso();
	const messageId = crypto.randomUUID();
	const metadata = { ...nonNullRecord(input.metadata) };
	// A run-ended reply has a stored runtime session key. Normalizing it
	// would send a reply for a bare message API key to a different chat.
	const conversationId =
		context.authType === "service-binding" &&
		metadata.source === "agent-run-ended" &&
		input.conversationId?.trim()
			? input.conversationId
			: normalizeTediConversationId(input.conversationId);
	delete metadata.personalRequest;
	// inbox-wake synthetic turns skip voice-transcription (content is already
	// a plain system string) and the isolate preflight check (the DO delivers
	// even when a health probe would stale-fail a cold isolate).
	const dispatchMode =
		typeof metadata.dispatchMode === "string" ? metadata.dispatchMode : null;
	const isInboxWakeTurn = dispatchMode === "kernel-inbox-wake";
	const { content: dispatchContent, voiceTranscript } = isInboxWakeTurn
		? {
				content: input.content,
				voiceTranscript: undefined,
			}
		: await resolveVoiceMessageContent({
				env: context.env,
				content: input.content,
				attachments: input.attachments,
				logContext: "cognitiveRuntime.enqueueMessage",
				transcribe: transcribeAudioAttachment,
				gatewayMetadata: {
					orgId: tedi.organizationId,
					tediId: tedi.id,
					source: "voice-stt",
				},
				billing: input.attachments?.some((a) => a.type === "audio")
					? createVoiceBilling({
							env: context.env,
							organizationId: tedi.organizationId,
							tediId: tedi.id,
							userId:
								context.authType === "user" ? context.user?.sub : undefined,
							source: "operator",
						})
					: undefined,
			});
	// Recheck at delivery for previously approved, planned, and retried Home work.
	if (
		typeof metadata.homeRunId === "string" &&
		!(context.authType === "service-binding" && metadata.agentRunEnded === true)
	) {
		const order = nonNullRecord(metadata.delegationWorkOrder);
		const requirement = ExecutionRequirementSchema.safeParse(
			order?.executionRequirement,
		);
		const pushRefusal = declaredCloudPushRefusal(
			requirement.data,
			tedi.repoConfig?.repoUrl,
		);
		if (pushRefusal) {
			return {
				idempotencyKey: input.idempotencyKey,
				conversationId,
				status: "failed",
				error: pushRefusal,
			};
		}
	}
	const attachments = normalizeMessageAttachments(input.attachments);
	const turnMetadata = voiceTranscript
		? {
				...metadata,
				voiceTranscript,
			}
		: metadata;
	const runtimeBackend = "cloudflare-agents" as const;
	const runtimeMetadata = {
		...metadata,
		source: "cognitiveRuntime.enqueueMessage",
		dispatch: "tedi.isolate.inject",
	};

	// PREFLIGHT: check D1-cached lifecycle health before writing ledger rows.
	// `healthForIsolateTedi` is a cheap read of already-loaded tedi fields.
	//
	// - unreachable/stopped → bail immediately (runtime_unavailable); the
	//   isolate body is known-dead and inject would 503 anyway.
	// - starting (status=provisioning) → attempt one active /__admin/agent-diag
	//   probe with a tight timeout; if it fails, treat as unavailable.
	// - healthy/degraded → proceed unchanged (zero added latency on hot path).
	// kernel-inbox-wake turns skip preflight — they are synthetic system turns
	// injected by the DO alarm and must deliver regardless of the cached health.
	if (!isInboxWakeTurn) {
		const preflightHealth = healthForIsolateTedi(tedi);
		let bootStatus: "runtime_unavailable" | "runtime_starting" | "ok" =
			preflightHealth === "unreachable" || preflightHealth === "stopped"
				? "runtime_unavailable"
				: preflightHealth === "starting"
					? "runtime_starting"
					: "ok";
		if (bootStatus === "runtime_starting") {
			// Active probe — 3s hard cap so a cold/slow runtime doesn't block.
			try {
				await Promise.race([
					getAgentDiagnostics(provConfig),
					new Promise<never>((_, reject) =>
						setTimeout(() => reject(new Error("preflight timeout")), 3000),
					),
				]);
				bootStatus = "ok";
			} catch {
				bootStatus = "runtime_unavailable";
			}
		}
		if (bootStatus === "runtime_unavailable") {
			console.warn(
				"[cognitiveRuntime.enqueueMessage] preflight: isolate unreachable — skipping dispatch",
				{
					tediId: input.tediId,
					tediStatus: tedi.status,
				},
			);
			await insertRuntimeEvent(context, {
				organizationId: tedi.organizationId,
				tediId: input.tediId,
				kind: "run.failed",
				conversationId,
				runId: input.idempotencyKey,
				messageId,
				payload: {
					error: "Runtime preflight failed: tedi is unreachable or stopped",
					reason: "runtime_unavailable" satisfies RunTerminalReason,
				},
				runtimeBackend,
				runtimeExternalId: input.idempotencyKey,
				runtimeMetadata: {
					...runtimeMetadata,
					preflightOnly: true,
				},
			});
			return {
				idempotencyKey: input.idempotencyKey,
				conversationId,
				status: "failed" as const,
				reason: "runtime_unavailable" as const,
				error: "Runtime preflight failed: tedi is unreachable or stopped",
			};
		}
	}

	markStep("preflightMs");
	// Pre-write the idempotency row so even if the bridge timeline
	// races the first event ingest, the mapping is visible. Bridge
	// also writes (UPSERT semantics via primary key conflict path).
	try {
		await upsertChatDispatchIdempotency(context.db, {
			idempotencyKey: input.idempotencyKey,
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			conversationId,
			status: "queued",
			createdAt,
		});
	} catch (error) {
		console.warn(
			"[cognitiveRuntime.enqueueMessage] failed to write idempotency row",
			{ exception: safeExceptionTopology(error) },
		);
	}

	// The Agent runtime's ledger-mirror writes the full run chain under the
	// REAL run id (`{tediId}:mcp:{sanitized(idempotencyKey)}`). A pre-write
	// keyed off the RAW idempotency key would never match and strand a
	// forever-queued pair that sweepOrphanRuns later false-seals as run.failed.
	// Let the body own the ledger.
	//
	// Ledger pre-admit: `predictAgentRunId` computes
	// the SAME deterministic id the isolate will independently derive from
	// this exact `clientRequestId` (both funnel through the shared
	// `buildRuntimeRunId`, and its sanitizer is idempotent, so pre- vs
	// post-sanitize order never diverges the two ids). Admitting under that
	// id — instead of only at the isolate's own `run.started` echo below —
	// means a crash between accepting this request and the isolate's queue
	// actually taking it is a ledgered, requeue-eligible row instead of an
	// invisible loss. `recordTediSubmissionStarted`/`admitSubmission` are
	// idempotent on this deterministic id, so the choke-point admit at
	// `run.started` (below) safely no-ops into the same row — this is not a
	// new race, it's a third caller into an already-proven-safe idempotent
	// path (the isolate's own ledger-mirror admit already races the same
	// admit today). Fail-soft: a prediction/pre-admit failure must never
	// block dispatch — the choke-point admit is the fallback of record.
	let predictedRunId: string | undefined;
	let submissionPreAdmitted = false;
	try {
		// Runtime identity resolves to the canonical tedi row id before inject.
		// The DO routing name (isolateAgentId/slug) is not its ledger identity.
		// A cold accept timeout must still return the id the child will publish.
		markStep("idempotencyMs");
		predictedRunId = predictAgentRunId({
			clientRequestId: input.idempotencyKey,
			tediId: tedi.id,
		});
		await recordTediSubmissionStarted(context.db, {
			tediId: input.tediId,
			runId: predictedRunId,
			organizationId: tedi.organizationId,
			conversationId,
			runtimeBackend,
		});
		submissionPreAdmitted = true;
	} catch (error) {
		console.warn(
			"[cognitiveRuntime.enqueueMessage] ledger pre-admit failed; dispatch continues, choke-point admit remains the fallback",
			{ exception: safeExceptionTopology(error) },
		);
	}

	const personalRequest = predictedRunId
		? await admitPersonalRequest(context, {
				organizationId: tedi.organizationId,
				tediId: tedi.id,
				runId: predictedRunId,
				conversationId,
				createdAt,
			})
		: false;
	markStep("admittedMs");
	// Always use async-supervised inject so callers get a quick accept
	// instead of being capped by the synchronous inject request lifetime.
	try {
		const result = await injectAgentMessage(provConfig, {
			message: dispatchContent,
			session: conversationId,
			...(attachments?.length
				? {
						attachments,
					}
				: {}),
			clientRequestId: input.idempotencyKey,
			metadata: {
				...metadata,
				...(personalRequest === true ? { personalRequest: true } : {}),
			},
			async: true,
			actingUserId: actingMemberSubject(context),
		}).then((injected) => ({
			success: injected.success,
			error: injected.error,
			idempotencyKey: input.idempotencyKey,
			conversationId: injected.session_key ?? conversationId,
			runId: injected.run_id,
			status: injected.success ? ("queued" as const) : ("failed" as const),
		}));
		if (!result.success) {
			// Settle the pre-admitted row (if any) under the SAME predicted id —
			// never `input.idempotencyKey`, which is not what was pre-admitted.
			// No terminal ledger event will ever reference `predictedRunId` on
			// this path (the `run.failed` event below is keyed off the raw
			// idempotency key, matching today's behavior), so without this the
			// pre-admitted row would sit `running` until the 15-min timeout sweep.
			if (predictedRunId) {
				await settleTediSubmission(context.db, {
					runId: predictedRunId,
					organizationId: tedi.organizationId,
					outcome: "failed",
					error: result.error ?? "enqueue rejected by tedi gateway",
				});
			}
			await insertRuntimeEvent(context, {
				organizationId: tedi.organizationId,
				tediId: input.tediId,
				kind: "run.failed",
				conversationId,
				runId: input.idempotencyKey,
				messageId,
				payload: {
					error: result.error ?? "enqueue rejected by tedi gateway",
					reason: "dispatch_failed" satisfies RunTerminalReason,
				},
				runtimeBackend,
				runtimeExternalId: input.idempotencyKey,
				runtimeMetadata,
			});
			return {
				idempotencyKey: input.idempotencyKey,
				conversationId,
				runId: result.runId,
				status: "failed" as const,
				error: result.error ?? "enqueue rejected by tedi gateway",
				reason: "dispatch_failed" as const,
			};
		}
		if (result.runId) {
			markStep("injectedMs");
			const sessionKey = result.conversationId ?? conversationId;
			const ledgerPrefix = tedi.slug || tedi.id;
			const ledgerConversationId = sessionKey.startsWith(`${ledgerPrefix}:`)
				? sessionKey
				: `${ledgerPrefix}:${sessionKey}`;
			try {
				if (typeof context.db.update === "function") {
					await updateChatDispatchRunId(context.db, {
						idempotencyKey: input.idempotencyKey,
						runId: result.runId,
						mappedAt: nowIso(),
					});
				}
			} catch (error) {
				console.warn(
					"[cognitiveRuntime.enqueueMessage] failed to map isolate run id",
					{ exception: safeExceptionTopology(error) },
				);
			}
			await insertRuntimeEvent(context, {
				id: `${result.runId}:0`,
				organizationId: tedi.organizationId,
				tediId: input.tediId,
				kind: "message.received",
				conversationId: ledgerConversationId,
				runId: result.runId,
				messageId,
				sequence: 0,
				payload: {
					role: "user",
					content: dispatchContent,
					attachments,
					metadata: turnMetadata,
				},
				runtimeBackend,
				runtimeExternalId: input.idempotencyKey,
				runtimeMetadata,
				createdAt,
			});
			markStep("receivedMs");
			await insertRuntimeEvent(context, {
				id: `${result.runId}:1`,
				organizationId: tedi.organizationId,
				tediId: input.tediId,
				kind: "run.started",
				conversationId: ledgerConversationId,
				runId: result.runId,
				messageId,
				sequence: 1,
				payload: {
					status: "queued",
					inputMessageId: messageId,
				},
				runtimeBackend,
				runtimeExternalId: input.idempotencyKey,
				runtimeMetadata,
				createdAt,
			});
			markStep("recordedMs");
			console.info({ event: "tedi.enqueue_message.steps", ...steps });
		}
		return {
			idempotencyKey: input.idempotencyKey,
			conversationId,
			runId: result.runId,
			status: "queued" as const,
		};
	} catch (error) {
		const message =
			error instanceof ProvisioningHttpError
				? error.message
				: error instanceof Error
					? error.message
					: "Failed to enqueue tedi message";
		// A client-side deadline does NOT prove the service-binding request was
		// rejected. Cloudflare can keep delivering it after our AbortSignal fires;
		// that is exactly what happens while a cold Agent DO finishes identity
		// hydration. The deterministic submission was durably admitted before the
		// request, so keep supervising that same run. Its terminal runtime event
		// will settle it, or the submission recovery sweep can safely requeue a
		// provably pre-input attempt. Never retry here: the delivery outcome is
		// unknown and a replacement request could duplicate side effects.
		if (
			error instanceof ProvisioningHttpError &&
			error.timedOut &&
			submissionPreAdmitted &&
			predictedRunId
		) {
			console.warn(
				"[cognitiveRuntime.enqueueMessage] runtime admission timed out; preserving pre-admitted run for reconciliation",
				{ tediId: input.tediId, runId: predictedRunId },
			);
			const mapping = {
				idempotencyKey: input.idempotencyKey,
				tediId: input.tediId,
				organizationId: tedi.organizationId,
				conversationId,
				runId: predictedRunId,
				createdAt,
				mappedAt: nowIso(),
			};
			try {
				const mapped = await preserveChatDispatchRunId(
					context.db,
					mapping,
				).catch((mappingError: unknown) => {
					if (!isPostgresDisconnect(mappingError)) throw mappingError;
					// Replay only the idempotent write; the pool replaces the failed connection.
					return preserveChatDispatchRunId(context.db, mapping);
				});
				if (!mapped)
					throw new Error(
						"Chat dispatch mapping conflicts with an existing row",
					);
			} catch (mappingError) {
				console.error(
					"[cognitiveRuntime.enqueueMessage] failed to map outcome-unknown run id",
					{
						tediId: mapping.tediId,
						runId: mapping.runId,
						exception: safeExceptionTopology(mappingError),
					},
				);
			}
			return {
				idempotencyKey: input.idempotencyKey,
				conversationId,
				runId: predictedRunId,
				status: "queued" as const,
			};
		}
		// Same fallback-settle rationale as the `!result.success` branch above
		// for definite failures: without a durable ambiguous-timeout admission,
		// there is no supervised run to preserve, so close the pre-admitted row.
		if (predictedRunId) {
			await settleTediSubmission(context.db, {
				runId: predictedRunId,
				organizationId: tedi.organizationId,
				outcome: "failed",
				error: message,
			});
		}
		await insertRuntimeEvent(context, {
			organizationId: tedi.organizationId,
			tediId: input.tediId,
			kind: "run.failed",
			conversationId,
			runId: input.idempotencyKey,
			messageId,
			payload: {
				error: message,
				reason: "dispatch_failed" satisfies RunTerminalReason,
			},
			runtimeBackend,
			runtimeExternalId: input.idempotencyKey,
			runtimeMetadata,
		});
		return {
			idempotencyKey: input.idempotencyKey,
			conversationId,
			status: "failed" as const,
			error: message,
			reason: "dispatch_failed" as const,
		};
	}
}
