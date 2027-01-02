import { inboundTraceIdFromHeaders } from "@tedix/mcp-shared/trace-context";
import {
	assertOriginalExecutionRestriction,
	resolveTurnExecutionRestriction,
} from "./turn-execution-restriction";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { TediTurnTimeLimitMinutesSchema } from "@tedix/api-contract/schemas/tedi-turn-time-limit";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { stripMemberOnlyInjectFields } from "@tedix/mcp-shared/auth/caller-trust";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import { type AudioAttachment, type TurnImagePart } from "@tedix/voice/stt";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import {
	type AdaptiveLearningMode,
	adaptiveLearningModeForTurn,
} from "./adaptive-learning";
import { sanitizeChatAttachments } from "./chat-attachments";
import type { ChatTurnParams } from "./chat-turn-input";
import {
	chatTurnErrorResponse,
	isDuplicateWorkflowInstanceError,
	recordQueuedChatTurn,
	settledChatTurnReceipt,
	workflowDispatchDiagnostics,
} from "./durable-messages-send";
import { isHomeWorkOrderTurn } from "./cognitive-addenda";
import { buildRunId, buildWorkflowInstanceId } from "./ledger-turn-identity";
import {
	actingMemberForRequest,
	scheduledSkillSignInForInject,
} from "./mcp-authorization";
import { callerTrustTierForRequest } from "./mcp-caller-trust";
import { msSinceArrival, requestStartSteps } from "./object-start-marks";
import { parseOperatorConsent } from "./operator-consent";
import { delegationBudgetForMetadata } from "./delegation-budget";
import { turnTimeBudget } from "./turn-time-limit";
import {
	prepareAsyncInjectContext,
	prepareInjectWorkContext,
} from "./request-inject-context";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function injectTurn(
	host: Pick<
		RuntimeRequestHost,
		| "ensureIdentity"
		| "state"
		| "imageCleanupJournal"
		| "isWorkflowRunCanceled"
		| "ctx"
		| "sessionRepo"
		| "eventOutbox"
		| "getPlatformClient"
		| "unknownRecord"
		| "acceptRuntimeTurn"
		| "assertChatTurnActive"
		| "resolveAttachmentTurn"
		| "prepareWorkflowImages"
		| "recordWorkflowDispatch"
		| "clearWorkflowDispatch"
		| "dispatchAdmittedChatWorkflow"
		| "name"
		| "reconcileChatWorkflowTerminal"
		| "runDurableChatTurn"
	>,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	// Server-side message inject for isolate tedis — the runtime-kind-aware
	// equivalent of the container's `/api/admin/notify`. Drives ONE turn
	// through the SAME `TediSessionHarness` + ledger path the mesh/Tedix OS paths
	// use through ChatTurnWorkflow — so an operator/system
	// send produces the same per-session context + durable event chain.
	// Admission waits until the durable workflow and canonical task are
	// pollable, then acknowledges with the stable run id. A settled
	// redelivery returns the existing assistant receipt.
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	const handlerMs = msSinceArrival(request);
	await host.ensureIdentity(hints);
	const identityMs = msSinceArrival(request);
	const body: unknown = await request.json().catch(() => null);
	const bodyMs = msSinceArrival(request);
	if (!isRecord(body)) {
		return Response.json(
			{ ok: false, success: false, error: "invalid_json" },
			{ status: 400 },
		);
	}
	let payload = body as {
		session_key?: string;
		text?: string;
		message?: string;
		client_request_id?: string;
		trace_id?: string;
		message_id?: string;
		idempotency_key?: string;
		attachments?: AudioAttachment[];
		learning_mode?: AdaptiveLearningMode;
		executionRestriction?: unknown;
		metadata?: Record<string, unknown>;
		/** Minutes the caller waits; a delegated turn uses its work order instead. */
		time_limit_minutes?: unknown;
		/**
		 * Async-supervised inject (kernel delegation). When true the DO
		 * accepts the message, dispatches ChatTurnWorkflow, and returns
		 * `202 { accepted, run_id }`
		 * immediately — the turn is NOT bound to this HTTP request, so a cold
		 * DO's first turn (MCP bind + guidance load + LLM call) is not capped
		 * by the caller's inject timeout. The full ledger chain lands under the
		 * deterministic run id when the scheduled turn runs, and Home reconciles
		 * via terminal events. Absent/false ⇒ the synchronous path below
		 * (operator/mesh inject that needs the reply inline) is UNCHANGED.
		 */
		async?: boolean;
	};
	let executionRestriction:
		| import("@tedix/api-contract/schemas/turn-execution-restriction").TurnExecutionRestriction
		| undefined;
	try {
		executionRestriction = resolveTurnExecutionRestriction(
			payload.executionRestriction,
			{ sessionKey: payload.session_key || DEFAULT_SESSION_KEY },
		);
	} catch (error) {
		return Response.json({ error: String(error) }, { status: 400 });
	}
	const callerTrust = callerTrustTierForRequest(request.headers);
	const noFunds = request.headers.get("X-Tedix-No-Funds") === "true";
	const actingUserId = actingMemberForRequest(request);
	const scheduledSkillSignIn = scheduledSkillSignInForInject(request);
	// Defense in depth: the gateway already strips these for non-members.
	payload = stripMemberOnlyInjectFields(payload, callerTrust);
	const text = (payload.text ?? payload.message ?? "").trim();
	if (!text) {
		return Response.json(
			{ ok: false, success: false, error: "text is required" },
			{ status: 400 },
		);
	}
	const timeLimit = TediTurnTimeLimitMinutesSchema.optional().safeParse(
		payload.time_limit_minutes,
	);
	if (!timeLimit.success || (timeLimit.data && payload.async !== true)) {
		return Response.json(
			{
				ok: false,
				success: false,
				error:
					"time_limit_minutes must be a whole number from 10 to 60, on an async turn",
			},
			{ status: 400 },
		);
	}
	// Stable runId source: prefer the inbound message id / idempotency key
	// the caller carries; otherwise require an explicit client_request_id.
	// No Date.now() fallback — a redelivered inject with the same id must
	// dedup to the same runId.
	const clientRequestId = (
		payload.client_request_id ??
		payload.message_id ??
		payload.idempotency_key ??
		""
	).trim();
	const traceId =
		payload.trace_id?.trim() || inboundTraceIdFromHeaders(request.headers);
	if (!clientRequestId) {
		return Response.json(
			{
				ok: false,
				success: false,
				error:
					"client_request_id (or message_id / idempotency_key) is required",
			},
			{ status: 400 },
		);
	}
	// Async-supervised inject (kernel delegation): accept immediately and
	// dispatch to ChatTurnWorkflow (durable, eviction-surviving). Each
	// step.do() is a checkpoint — the root cause of the runtime_dropped bug
	// where DO alarm contexts die before any in-DO code executes.
	//
	// ATTACHMENT-BEARING turns (audio / image): resolveAttachmentTurn() runs
	// HERE in the inject handler (before the 202 response) to produce a text
	// transcript. STT latency (~1-3s) delays the 202 slightly — acceptable
	// for async-supervised inject which is already non-instant. The resolved
	// transcript is passed as userText into the same workflow path as text
	// turns, making attachment turns durable and cancelable.
	//
	// Resolved image payloads stay in private R2. Only compact references
	// cross Workflow and Pi persistence; the provider bridge materializes them
	// for inference without writing the bytes into durable session rows.
	if (payload.async === true) {
		const sessionKey = payload.session_key || DEFAULT_SESSION_KEY;
		const runId = buildRunId(host.state.tediId, clientRequestId, "mcp");
		// Where an accepted turn's wait before the 202 goes, step by step.
		const acceptStartedAt = Date.now();
		const acceptSteps: Record<string, number> = {};
		const acceptStep = (name: string) => {
			acceptSteps[name] = Date.now() - acceptStartedAt;
		};
		return host.imageCleanupJournal().withRun(runId, async () => {
			try {
				if (await host.isWorkflowRunCanceled(runId)) {
					return Response.json(
						{
							success: true,
							accepted: false,
							canceled: true,
							run_id: runId,
							session_key: sessionKey,
						},
						{ status: 202 },
					);
				}
				// Redelivery fast-path, mirroring runDurableChatTurn: the same
				// client_request_id ⇒ the same `${runId}:2`-keyed committed row. A
				// settled turn must return in-band ("a settled turn keeps its
				// in-band shape untouched" — the mcp-bridge task contract);
				// re-dispatching instead throws instance.already_exists below and
				// turned an idempotent retry into a 500 the caller read as an
				// empty reply.
				await assertOriginalExecutionRestriction(
					host.ctx.storage,
					runId,
					executionRestriction,
				);
				const assistantKey = deriveIdempotencyKey(runId, "assistant");
				const settledTurn = host.sessionRepo.findTurnByIdempotencyKey(
					sessionKey,
					assistantKey,
				);
				if (settledTurn) {
					await assertOriginalExecutionRestriction(
						host.ctx.storage,
						runId,
						executionRestriction,
						true,
					);
					await host.eventOutbox.redriveRun(runId);
					return Response.json({
						success: true,
						...(await settledChatTurnReceipt(await host.getPlatformClient(), {
							runId,
							sessionKey,
							assistant: settledTurn,
						})),
					});
				}
				const attachments = sanitizeChatAttachments(payload.attachments) ?? [];
				const metadata = host.unknownRecord(payload.metadata);
				const context = prepareAsyncInjectContext(metadata, callerTrust);
				if (context instanceof Response) return context;
				const {
					authorityMode,
					authorityEnvelope,
					capabilityPlan,
					workItemId,
					homeRunId,
					personChatConversationId,
					executionSurface,
					repositoryMode,
					trustedInstructionOrigin,
					turnModel,
					queueLane,
				} = context;
				// Operator-consent attestation: read from request
				// HEADERS only — the edge strips/stamps them, so payload metadata (a
				// tenant-reachable surface) can never author consent.
				const operatorConsent = parseOperatorConsent(request.headers);

				// A request trace identifies one delivery, not the accepted turn input.
				// The first delivery also fixes the time limit.
				const {
					trace_id: _deliveryTraceId,
					time_limit_minutes: _timeLimit,
					...admittedPayload
				} = payload;
				await host.acceptRuntimeTurn(runId, sessionKey, {
					kind: "inject",
					payload: admittedPayload,
					operatorConsent,
					...(scheduledSkillSignIn ? { scheduledSkillSignIn } : {}),
				});
				await host.assertChatTurnActive(runId);
				acceptStep("acceptedMs");
				// Resolve attachments (STT transcription + context notes) before
				// dispatching to the workflow. For text-only turns this is a no-op
				// pass-through. For voice/attachment turns this produces the
				// transcript that becomes userText.
				let userText = text;
				let turnImages: TurnImagePart[] = [];
				if (attachments.length > 0) {
					let resolved: { content: string; images: TurnImagePart[] };
					try {
						resolved = await host.resolveAttachmentTurn(text, attachments, {
							runId,
							sessionKey,
							actingUserId,
							...(turnModel ? { modelRef: turnModel.modelRef } : {}),
						});
					} catch (e) {
						const error =
							e instanceof Error ? e.message : "attachment resolution failed";
						console.warn(
							"[isolate.do] async-inject attachment resolution failed",
							{ exception: exceptionTopology(error) },
						);
						return Response.json(
							{ ok: false, success: false, error },
							{ status: 500 },
						);
					}
					if (!resolved.content.trim()) {
						return Response.json(
							{ ok: false, success: false, error: "text is required" },
							{ status: 400 },
						);
					}
					userText = resolved.content;
					turnImages = resolved.images;
				}

				const workContext = prepareInjectWorkContext(
					userText,
					metadata,
					homeRunId,
					workItemId,
				);
				userText = workContext.userText;
				const { taskReference } = workContext;
				// Single durable path for all turns (text and attachment).
				const { tediId, slug } = host.state;
				// Cloudflare Workflow instance ids reject colons (and other
				// punctuation) — kernel client_request_ids are colon-delimited, so a
				// raw id throws `instance.invalid_id`. Derive a deterministic, valid
				// id (same input → same id keeps redelivery idempotent).
				const workflowInstanceId = buildWorkflowInstanceId(clientRequestId);
				const imageRefs = await host.prepareWorkflowImages(
					runId,
					workflowInstanceId,
					turnImages,
					sessionKey,
				);
				acceptStep("attachmentsMs");
				const conversationId = buildTediConversationId({
					tediRef: slug || tediId,
					sessionKey,
				});
				const originalDispatch = await host.ctx.storage.get<{
					params: ChatTurnParams;
				}>(`runtime-admission-workflow:${runId}`);
				if (
					originalDispatch !== undefined &&
					(!Number.isSafeInteger(originalDispatch.params?.userTs) ||
						originalDispatch.params.userTs < 0)
				)
					throw new Error("Original admitted workflow timestamp unavailable");
				const injectUserTs = originalDispatch?.params.userTs ?? Date.now();
				// Each gateway retry carries its own request trace; the turn keeps the first.
				const turnTraceId = originalDispatch
					? originalDispatch.params.traceId
					: traceId;
				const delegationBudget = homeRunId
					? delegationBudgetForMetadata(metadata, injectUserTs)
					: originalDispatch
						? originalDispatch.params.delegationBudget
						: timeLimit.data === undefined
							? undefined
							: turnTimeBudget(timeLimit.data, injectUserTs);
				const learningMode =
					payload.learning_mode ?? adaptiveLearningModeForTurn({ userText });
				const recorded = await host.recordWorkflowDispatch(workflowInstanceId, {
					runId,
					traceId: turnTraceId,
					workItemId,
					sessionKey,
					userText,
					userTs: injectUserTs,
					...(delegationBudget?.closing
						? { runUntil: delegationBudget.closing.until }
						: {}),
				});
				if (!recorded)
					throw new Error(
						`Cannot dispatch tedi run ${runId}: durable context unavailable`,
					);
				acceptStep("recordedMs");
				// The cancel request and this inject can interleave at any awaited
				// operation above. Re-check immediately before creating the native
				// Workflow instance; a recorded cancel owns admission.
				if (await host.isWorkflowRunCanceled(runId)) {
					await host.clearWorkflowDispatch(workflowInstanceId, "cancelled");
					return Response.json(
						{
							success: true,
							accepted: false,
							canceled: true,
							run_id: runId,
							session_key: sessionKey,
						},
						{ status: 202 },
					);
				}
				await host
					.imageCleanupJournal()
					.beforeDispatch(runId, workflowInstanceId);
				// The run is already stored here and the start watchdog starts a
				// missing Workflow, so the queued record need not wait for the
				// start. Acceptance still waits for both.
				const queuedRecord = (async () => {
					await recordQueuedChatTurn(await host.getPlatformClient(), {
						tediId,
						runId,
						conversationId,
						userTs: injectUserTs,
						sessionKey,
						traceId: turnTraceId,
					});
					acceptStep("queuedRecordedMs");
				})();
				// Its failure is raised where it is awaited below.
				queuedRecord.catch(() => undefined);
				try {
					await host.dispatchAdmittedChatWorkflow(
						"CHAT_TURN_WORKFLOW",
						{
							agentName: host.name,
							sessionKey,
							userText,
							...(imageRefs?.length ? { imageRefs } : {}),
							userTs: injectUserTs,
							conversationId,
							runId,
							traceId: turnTraceId,
							clientRequestId,
							learningMode:
								noFunds || executionRestriction ? "disabled" : learningMode,
							executionRestriction,
							workItemId,
							homeRunId,
							...(personChatConversationId ? { personChatConversationId } : {}),
							...(typeof metadata?.homeConversationId === "string" &&
							metadata.homeConversationId.startsWith("home:")
								? { homeConversationId: metadata.homeConversationId }
								: {}),
							...(isHomeWorkOrderTurn(metadata) ? { homeWorkOrder: true } : {}),
							...(taskReference ? { taskReference } : {}),
							personalRequest: metadata?.personalRequest === true,
							...(queueLane ? { queueLane } : {}),
							executionSurface,
							repositoryMode,
							delegationBudget,
							authorityMode,
							capabilityPlan,
							...(authorityEnvelope ? { authorityEnvelope } : {}),
							...(operatorConsent ? { operatorConsent } : {}),
							trustedInstructionOrigin,
							callerTrust,
							noFunds,
							...(turnModel ? { turnModel } : {}),
							...(actingUserId ? { actingUserId } : {}),
							...(scheduledSkillSignIn ? { scheduledSkillSignIn } : {}),
						},
						// Agent binding can't be auto-detected from the class name in
						// this dispatch context (runWorkflow throws "Could not detect
						// Agent binding name" otherwise), so pass it explicitly — the DO
						// binding is TEDI_AGENT → AgentTediDO; the workflow calls back
						// into the DO hooks through it.
						{ id: workflowInstanceId, agentBinding: "TEDI_AGENT" },
					);
					acceptStep("dispatchedMs");
				} catch (e) {
					if (isDuplicateWorkflowInstanceError(e)) {
						// Reconcile native terminal state before reusing a dispatch context
						// that completion may have cleared during this redelivery.
						await host.reconcileChatWorkflowTerminal({
							workflowInstanceId,
							attempt: 0,
						});
						const committedTurn = host.sessionRepo.findTurnByIdempotencyKey(
							sessionKey,
							assistantKey,
						);
						if (committedTurn) {
							await host.eventOutbox.redriveRun(runId);
							return Response.json({
								success: true,
								...(await settledChatTurnReceipt(
									await host.getPlatformClient(),
									{ runId, sessionKey, assistant: committedTurn },
								)),
							});
						}
						await queuedRecord;
						return Response.json(
							{
								success: true,
								accepted: true,
								run_id: runId,
								session_key: sessionKey,
							},
							{ status: 202 },
						);
					}
					console.warn("[isolate.do] async-inject workflow dispatch failed", {
						exception: exceptionTopology(e),
						...workflowDispatchDiagnostics(e),
					});
					await queuedRecord.catch(() => undefined);
					throw e;
				}

				await queuedRecord;
				console.info({
					event: "tedi.inject.accept_steps",
					...requestStartSteps(request),
					handlerMs,
					identityMs,
					bodyMs,
					...acceptSteps,
					totalMs: msSinceArrival(request),
				});

				return Response.json(
					{
						success: true,
						accepted: true,
						run_id: runId,
						session_key: sessionKey,
					},
					{ status: 202 },
				);
			} catch (error) {
				return chatTurnErrorResponse(error, {
					runId,
					sessionKey,
					clientRequestId,
				});
			}
		});
	}
	try {
		const turnInput = {
			sessionKey: payload.session_key || DEFAULT_SESSION_KEY,
			text,
			clientRequestId,
			traceId,
			attachments: sanitizeChatAttachments(payload.attachments),
			learningMode: payload.learning_mode,
			executionRestriction,
			callerTrust,
			noFunds,
			...(actingUserId ? { actingUserId } : {}),
		};
		const result = await host.runDurableChatTurn(turnInput);
		return Response.json({ success: true, ...result });
	} catch (err) {
		// Non-2xx on a caught runtime error so callers (provisioning /
		// operator tooling) can distinguish a failed turn from a successful
		// one — a 200 with {ok:false} reads as success to most HTTP clients.
		return Response.json(
			{
				ok: false,
				success: false,
				error: err instanceof Error ? err.message : String(err),
			},
			{ status: 500 },
		);
	}
}

export async function injectMeshTurn(
	host: Pick<RuntimeRequestHost, "ensureIdentity" | "meshInject">,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	// Cross-tedi mesh inject — THIS tedi delivers a message to a PEER tedi
	// in the same org and returns the peer's reply. Service-binding-only
	// (same trust gate as `/__internal/voice/consult`); the caller identity
	// is hydrated from the stamped `X-Tedi-*` headers, and the peer is
	// resolved + addressed DO→DO inside `meshInject`. The peer runs the
	// message through its OWN canonical loop, so it lands a first-class turn
	// (session + ledger + brain) on the receiving side.
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (!isServiceBinding(request.headers)) {
		return Response.json(
			{ ok: false, success: false, error: "Internal route" },
			{ status: 403 },
		);
	}
	await host.ensureIdentity(hints);
	const body: unknown = await request.json().catch(() => null);
	if (!isRecord(body)) {
		return Response.json(
			{ ok: false, success: false, error: "invalid_json" },
			{ status: 400 },
		);
	}
	const payload = body as {
		target?: string;
		target_slug?: string;
		session_key?: string;
		text?: string;
		message?: string;
		client_request_id?: string;
	};
	const target = (payload.target ?? payload.target_slug ?? "").trim();
	if (!target) {
		return Response.json(
			{ ok: false, success: false, error: "target is required" },
			{ status: 400 },
		);
	}
	const text = (payload.text ?? payload.message ?? "").trim();
	if (!text) {
		return Response.json(
			{ ok: false, success: false, error: "text is required" },
			{ status: 400 },
		);
	}
	const clientRequestId = (payload.client_request_id ?? "").trim();
	if (!clientRequestId) {
		return Response.json(
			{
				ok: false,
				success: false,
				error: "client_request_id is required",
			},
			{ status: 400 },
		);
	}
	const result = await host.meshInject({
		target,
		sessionKey: payload.session_key || DEFAULT_SESSION_KEY,
		text,
		clientRequestId,
	});
	if (!result.ok) {
		const { status, ...rest } = result;
		return Response.json({ success: false, ...rest }, { status });
	}
	return Response.json({ success: true, ...result });
}
