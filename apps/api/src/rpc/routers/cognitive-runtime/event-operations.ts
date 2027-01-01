import { listReadableRationaleIds } from "@tedix/db/queries/rationale-records/reads";
import {
	closedGeneralRuns,
	closedTediChats,
	readsAsTediRuntime,
	resolveDecisionReader,
} from "../../../services/decision-reader";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { sleep } from "@tedix/worker-kit/sleep";
import { artifactContributionCustody } from "./artifact-contribution-custody";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { callerReceivesBillingFigures } from "../../orpc-authorization";
import {
	childBillingReads,
	structuredResultValue,
} from "../kernel/child-run-event-result";
import { publicCapturedWorkResult } from "@tedix/api-contract/utils/billing-result-text";
import {
	decodeRuntimeEventCursor,
	type ListRuntimeEventsInput,
	type RecordRuntimeEventInput,
} from "@tedix/api-contract/schemas/cognitive-runtime-inputs";
import { bestRuntimeText } from "@tedix/api-contract/utils/runtime-events";
import { findDirectKernelParentRun } from "@tedix/db/queries/chat-dispatch";
import {
	getTediArtifactClaim,
	listRecentKernelRunsForOrganization,
} from "@tedix/db/queries/cognitive-runtime";
import {
	getTediRuntimeEventById,
	type TediRuntimeEventRow,
} from "@tedix/db/queries/tedi-runtime-event-writes";
import { listTediRuntimeEventsForRouter } from "@tedix/db/queries/tedi-runtime-events";
import {
	recordTediArtifactContributionReceipt,
	TediArtifactContributionReceiptConflictError,
} from "@tedix/db/queries/artifact-policy/contributions";
import { parseOwnedReadObservations } from "@tedix/mcp-shared/read-observation-receipt";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { auditActor } from "../../audit-helpers";
import { readOptionalHomePlanFromRun } from "../kernel/home-plan";
import { recordFileMentionOutcome } from "../os-output-mention-reply";
import { recordWorkMentionOutcome } from "../work-items/comment-helpers";
import { sameJsonValue, toJsonRecord } from "@tedix/db/utils/json";
import { isWorkstationEgressEventKind } from "./event-kinds";
import {
	DEFAULT_RUNTIME_BACKEND,
	insertRuntimeEvent,
	isTrustedRuntimeBridgeCaller,
	nowIso,
	requireTediAccess,
} from "./events-policy";
import {
	mappedDispatchRunIds,
	nextRuntimeEventCursor,
} from "./runtime-event-cursors";
import {
	nonNullRecord,
	normalizeRuntimeEvent,
	normalizeTediConversationIdForRead,
} from "./runtime-event-normalize";
import {
	notifyKernelChildApprovalBlock,
	notifyKernelChildComplete,
} from "./kernel-child-notifications";
import {
	findCompletedMessageForRun,
	promoteLatestDeltaToCompletedMessage,
	repairCompletedMessageContent,
} from "./completed-message-repair";
import { recordWorkstationEgressTraceBundle } from "./workstation-trace-bundle";
import { runtimeEventDedupSince } from "./event-reads";
import {
	isCompactionEventKind,
	startCompactionReflection,
} from "../../../services/compaction-reflection";
import { optionalString } from "@tedix/worker-kit/text";

type RuntimeEvent = ReturnType<typeof normalizeRuntimeEvent>;

/**
 * The tedi's activity stays complete, without the words of a chat the caller
 * cannot open or of a decision that came from one.
 */
async function withoutClosedChatText(
	context: BaseContext,
	tedi: Awaited<ReturnType<typeof requireTediAccess>>,
	events: RuntimeEvent[],
): Promise<RuntimeEvent[]> {
	if (readsAsTediRuntime(context, tedi.id)) return events;
	const decisionOf = (event: RuntimeEvent) =>
		event.kind === "decision.recorded" &&
		typeof event.payload?.action === "string"
			? optionalString(event.payload.rationaleRecordId)
			: undefined;
	const decisionIds = events.flatMap((event) => decisionOf(event) ?? []);
	const [closed, closedRuns, readable] = await Promise.all([
		closedTediChats(
			context,
			tedi,
			events.map((event) => event.conversationId),
		),
		closedGeneralRuns(context, tedi, events),
		decisionIds.length
			? listReadableRationaleIds(
					context.db,
					tedi.organizationId,
					decisionIds,
					await resolveDecisionReader(context, tedi.id),
				)
			: new Set<string>(),
	]);
	return events.map((event) => {
		if (
			(event.conversationId && closed.has(event.conversationId)) ||
			(event.runId && closedRuns.has(event.runId))
		) {
			const { payload: _payload, delta: _delta, ...rest } = event;
			return rest;
		}
		const decisionId = decisionOf(event);
		if (decisionId && !readable.has(decisionId)) {
			const { action: _action, ...payload } = event.payload!;
			return { ...event, payload };
		}
		return event;
	});
}

export async function listRuntimeEvents({
	context,
	input,
}: {
	context: BaseContext;
	input: ListRuntimeEventsInput;
}) {
	const tedi = await requireTediAccess(context, input.tediId);
	const limit = input.limit ?? 100;
	const mappedRunIds = await mappedDispatchRunIds(context, input);
	const conversationId = input.conversationId
		? normalizeTediConversationIdForRead(input.conversationId)
		: undefined;
	const rows = await listTediRuntimeEventsForRouter(context.db, {
		organizationId: tedi.organizationId,
		tediId: input.tediId,
		conversationId,
		runId: input.runId,
		runIds:
			input.runId && mappedRunIds.length > 0
				? [input.runId, ...mappedRunIds]
				: undefined,
		kind: input.kind,
		before: input.before ? decodeRuntimeEventCursor(input.before)! : undefined,
		since: input.since ? new Date(input.since).toISOString() : undefined,
		order: "desc",
		limit,
	});
	const receivesBilling = callerReceivesBillingFigures(context);
	const events = await withoutClosedChatText(
		context,
		tedi,
		rows.map((row) => {
			const event = normalizeRuntimeEvent(row);
			if (!event.payload) return event;
			if (receivesBilling) {
				const { billingFiguresProjected: _projected, ...payload } =
					event.payload;
				return { ...event, payload };
			}
			const results = childBillingReads(row).map(
				({ result }) => structuredResultValue(result) ?? result,
			);
			const payload = results.length
				? JSON.parse(
						publicCapturedWorkResult(JSON.stringify(event.payload), results),
					)
				: event.payload;
			return { ...event, payload };
		}),
	);
	return {
		// Summary mode: same schema, heavy fields shed. `payload` and long
		// `delta` streams dominate raw event reads; both are optional in TediRuntimeEventSchema, so the
		// compact rows stay contract-valid for every consumer.
		events: input.summary
			? events.map(({ payload: _payload, ...event }) => ({
					...event,
					...(typeof event.delta === "string" && event.delta.length > 200
						? { delta: `${event.delta.slice(0, 200)}…` }
						: {}),
				}))
			: events,
		nextBefore: nextRuntimeEventCursor(rows, limit),
	};
}

export async function recordRuntimeEvent({
	context,
	input,
}: {
	context: BaseContext;
	input: RecordRuntimeEventInput;
}) {
	const startedAt = Date.now();
	const tedi = await requireTediAccess(context, input.tediId);
	const accessMs = Date.now() - startedAt;
	const timings = { idempotencyReadMs: 0, insertMs: 0 };
	const trustedRuntime = isTrustedRuntimeBridgeCaller(context, input.tediId);
	const finish = async (event: ReturnType<typeof normalizeRuntimeEvent>) => {
		if (input.kind === "message.completed" && trustedRuntime) {
			// Retry the comment write even when the event is already in the ledger.
			await recordWorkMentionOutcome(context, tedi, event);
			await recordFileMentionOutcome(context, tedi, event);
		}
		const handlerMs = Date.now() - startedAt;
		if (handlerMs >= 150) {
			console.info({
				event: "cognitive_runtime_record_event",
				procedure: "cognitiveRuntime/recordEvent",
				kind: input.kind,
				handlerMs,
				accessMs,
				...timings,
			});
		}
		return { event };
	};
	const createdAt = input.createdAt ?? nowIso();
	const runtimeBackend = input.runtime?.backend ?? DEFAULT_RUNTIME_BACKEND;
	const incomingPayload = nonNullRecord(input.payload);
	const incomingContribution = nonNullRecord(
		incomingPayload?.artifactContributionReceipt,
	);
	let priorContributionEvent: TediRuntimeEventRow | null = null;
	let exactContributionRetry = false;
	const contributionClaims = new Map<
		string,
		Awaited<ReturnType<typeof getTediArtifactClaim>>
	>();
	if (incomingContribution) {
		const trustedRuntime = isTrustedRuntimeBridgeCaller(context, input.tediId);
		const rawIds = incomingContribution.artifactIds;
		const validIds =
			Array.isArray(rawIds) &&
			rawIds.length > 0 &&
			rawIds.length <= 20 &&
			rawIds.every(
				(value) =>
					typeof value === "string" && value.length > 0 && value.length <= 500,
			) &&
			new Set(rawIds).size === rawIds.length;
		const rawObservations = incomingContribution.observations;
		const parsedObservations = parseOwnedReadObservations(rawObservations);
		if (!trustedRuntime)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Runtime artifact contribution receipts require the trusted runtime bridge",
			);
		if (
			!input.conversationId ||
			!input.runId ||
			!(["tool.completed", "tool.failed"] as string[]).includes(input.kind) ||
			incomingContribution.version !== 1 ||
			!validIds ||
			!Array.isArray(rawObservations) ||
			parsedObservations.length !== rawObservations.length ||
			!(["observed_prefix", "unavailable"] as unknown[]).includes(
				incomingContribution.completeness,
			)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Malformed runtime artifact contribution receipt",
			);
		const lookupStartedAt = Date.now();
		priorContributionEvent = input.id
			? await getTediRuntimeEventById(
					context.db,
					{
						organizationId: tedi.organizationId,
						tediId: input.tediId,
					},
					input.id,
					{ since: runtimeEventDedupSince(createdAt) },
				)
			: null;
		timings.idempotencyReadMs += Date.now() - lookupStartedAt;
		if (
			priorContributionEvent &&
			(priorContributionEvent.kind !== input.kind ||
				priorContributionEvent.runId !== input.runId ||
				priorContributionEvent.conversationId !== input.conversationId ||
				(input.createdAt !== undefined &&
					priorContributionEvent.createdAt !== input.createdAt) ||
				(priorContributionEvent.toolCallId ?? undefined) !== input.toolCallId ||
				!sameJsonValue(priorContributionEvent.payload, incomingPayload))
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Canonical runtime contribution event does not match this trusted retry",
			);
		exactContributionRetry =
			!!priorContributionEvent &&
			priorContributionEvent.createdAt === input.createdAt &&
			(priorContributionEvent.sequence ?? undefined) === input.sequence &&
			(priorContributionEvent.delta ?? undefined) === input.delta &&
			(priorContributionEvent.messageId ?? undefined) === input.messageId &&
			(priorContributionEvent.artifactId ?? undefined) === input.artifactId &&
			(priorContributionEvent.approvalRequestId ?? undefined) ===
				input.approvalRequestId &&
			priorContributionEvent.runtimeBackend === runtimeBackend &&
			(priorContributionEvent.runtimeExternalId ?? undefined) ===
				input.runtime?.externalId &&
			(priorContributionEvent.runtimeExternalUrl ?? undefined) ===
				input.runtime?.externalUrl &&
			sameJsonValue(
				priorContributionEvent.runtimeMetadata,
				input.runtime?.metadata,
			);
		const candidate = {
			id: input.id ?? "",
			tediId: input.tediId,
			kind: input.kind,
			runId: input.runId,
			conversationId: input.conversationId,
			payload: incomingPayload ?? undefined,
			createdAt,
		};
		// Validate custody before insertion; retries cannot create their own historical exception.
		for (const artifactId of rawIds as string[]) {
			const artifact = await getTediArtifactClaim(context.db, artifactId);
			contributionClaims.set(artifactId, artifact);
			if (
				artifactContributionCustody(
					artifact,
					candidate,
					tedi.organizationId,
					exactContributionRetry,
				) === "conflict"
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"Runtime artifact does not match its contribution event",
				);
		}
	}
	if (input.kind === "message.completed") {
		const lookupStartedAt = Date.now();
		const existingCompleted = await findCompletedMessageForRun(context, {
			at: createdAt,
			conversationId: input.conversationId,
			runId: input.runId,
			tediId: input.tediId,
		});
		timings.idempotencyReadMs += Date.now() - lookupStartedAt;
		if (existingCompleted) {
			const incomingPayload = nonNullRecord(input.payload) ?? {};
			const incomingContent =
				bestRuntimeText(
					input.delta,
					incomingPayload.content,
					incomingPayload.text,
					incomingPayload.message,
					incomingPayload.data,
				) ?? "";
			return finish(
				await repairCompletedMessageContent(context, {
					existing: existingCompleted,
					content: incomingContent,
					mode: "runtime-completed",
					sourceEventId: input.id,
					sourcePayload: incomingPayload,
				}),
			);
		}
	}
	const event = priorContributionEvent
		? normalizeRuntimeEvent(priorContributionEvent)
		: await insertRuntimeEvent(
				context,
				{
					id: input.id,
					organizationId: tedi.organizationId,
					tediId: input.tediId,
					kind: input.kind,
					conversationId: input.conversationId,
					runId: input.runId,
					messageId: input.messageId,
					toolCallId: input.toolCallId,
					approvalRequestId: input.approvalRequestId,
					artifactId: input.artifactId,
					sequence: input.sequence,
					delta: input.delta,
					payload: input.payload,
					runtimeBackend,
					runtimeExternalId: input.runtime?.externalId,
					runtimeExternalUrl: input.runtime?.externalUrl,
					runtimeMetadata: input.runtime?.metadata,
					createdAt,
				},
				timings,
			);
	if (event.kind === "run.failed" && trustedRuntime) {
		await recordWorkMentionOutcome(context, tedi, event);
		await recordFileMentionOutcome(context, tedi, event);
	}
	const eventPayload = nonNullRecord(event.payload);
	const contribution = nonNullRecord(eventPayload?.artifactContributionReceipt);
	if (contribution) {
		const trustedRuntime = isTrustedRuntimeBridgeCaller(context, input.tediId);
		if (
			!trustedRuntime ||
			!event.conversationId ||
			!event.runId ||
			!incomingContribution ||
			!sameJsonValue(eventPayload, incomingPayload)
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Canonical runtime contribution event does not match this trusted retry",
			);
		}
		const artifactIds = Array.isArray(contribution.artifactIds)
			? contribution.artifactIds.filter(
					(value): value is string =>
						typeof value === "string" &&
						value.length > 0 &&
						value.length <= 500,
				)
			: [];
		const rawObservations = contribution.observations;
		const observations = parseOwnedReadObservations(rawObservations);
		const completeness = contribution.completeness;
		if (
			contribution.version !== 1 ||
			artifactIds.length === 0 ||
			artifactIds.length > 20 ||
			new Set(artifactIds).size !== artifactIds.length ||
			!Array.isArray(rawObservations) ||
			(rawObservations.length > 0 && observations.length === 0) ||
			(completeness !== "observed_prefix" && completeness !== "unavailable")
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Malformed runtime artifact contribution receipt",
			);
		}
		const canonicalObservations = JSON.stringify(observations);
		const persistedObservations = JSON.parse(canonicalObservations);
		const observationDigest = await sha256Hex(canonicalObservations);
		for (const artifactId of artifactIds) {
			const artifact = contributionClaims.get(artifactId) ?? null;
			const custody = artifactContributionCustody(
				artifact,
				event,
				tedi.organizationId,
				exactContributionRetry,
			);
			if (!artifact || custody === "conflict") {
				throw createError(
					ErrorCodes.CONFLICT,
					"Runtime artifact does not match its contribution event",
				);
			}
			if (custody === "rejected_producer_context") {
				await insertAuditEvent(context.db, {
					id: `runtime-contribution-rejected:${await sha256Hex(JSON.stringify([event.id, artifactId]))}`,
					organizationId: tedi.organizationId,
					...auditActor(context),
					action: "cognitive_runtime.artifact_contribution_rejected",
					resourceType: "tedi_runtime_event",
					resourceId: event.id,
					ignoreDuplicates: true,
					metadata: {
						artifactId,
						runId: event.runId!,
						conversationId: event.conversationId!,
						artifactRunId: artifact.runId,
						artifactConversationId: artifact.conversationId,
						reason: "producer_context_mismatch",
						disposition: "rejected",
					},
				});
				continue;
			}
			// Trusted workstation rows may intentionally remain URI-only. They are
			// private and unverifiable, but must not wedge the terminal outbox.
			if (!artifact.contentDigest && artifact.publicationState === "ready")
				continue;
			if (!artifact.contentDigest)
				throw createError(
					ErrorCodes.CONFLICT,
					"Runtime artifact is not ready for contribution binding",
				);
			try {
				await recordTediArtifactContributionReceipt(context.db, {
					id: `${event.id}:${artifactId}`,
					organizationId: tedi.organizationId,
					tediId: input.tediId,
					artifactId,
					producerRuntimeEventId: event.id,
					conversationId: event.conversationId,
					runId: event.runId,
					contentDigest: artifact.contentDigest,
					observationDigest,
					observations: persistedObservations,
					completeness,
					createdAt: event.createdAt,
					producerEventPayload: toJsonRecord(eventPayload ?? {}),
					allowLegacyNullConversation: custody === "legacy_workstation",
				});
			} catch (error) {
				if (error instanceof TediArtifactContributionReceiptConflictError)
					throw createError(
						ErrorCodes.CONFLICT,
						"Runtime artifact contribution conflicts with its immutable claim",
					);
				throw error;
			}
		}
	}
	if (input.runId && isWorkstationEgressEventKind(event.kind)) {
		const traceBundleWork = recordWorkstationEgressTraceBundle(context, {
			event,
			organizationId: tedi.organizationId,
		}).catch((error) => {
			console.warn(
				"[cognitiveRuntime.recordEvent] workstation egress trace bundle record failed",
				{ exception: safeExceptionTopology(error) },
			);
		});
		if (context.waitUntil) {
			context.waitUntil(traceBundleWork);
		} else {
			await traceBundleWork;
		}
	}
	// COMPACTION-TRIGGERED REFLECTION: compaction is the moment context is
	// actually dropped, and the DO already emits exactly one durable
	// `context.compacted` event per real cut. Reflect on THAT conversation
	// now, scoped to that tedi, instead of waiting for the 4am org-wide sweep
	// that has no idea what was lost. Fail-soft and off the response path —
	// a reflection outage must never fail the ledger write that carries the
	// compaction record itself.
	if (isCompactionEventKind(event.kind)) {
		const reflectionWork = startCompactionReflection({
			db: context.db,
			workflow: context.env.MEMORY_REFLECTION_WORKFLOW,
			eventId: event.id,
			organizationId: tedi.organizationId,
			tediId: input.tediId,
		}).then((outcome) => {
			if (outcome.status === "failed") {
				console.warn(
					"[cognitiveRuntime.recordEvent] compaction reflection failed to start",
					outcome.reason,
				);
			}
		});
		if (context.waitUntil) {
			context.waitUntil(reflectionWork);
		} else {
			await reflectionWork;
		}
	}
	if (input.kind === "run.completed" || input.kind === "message.delta") {
		await promoteLatestDeltaToCompletedMessage(context, {
			completedAt: input.kind === "run.completed" ? event.createdAt : undefined,
			conversationId: input.conversationId,
			organizationId: tedi.organizationId,
			runId: input.runId,
			runtimeBackend,
			tediId: input.tediId,
			triggerEventId: event.id,
		});
	}

	// Inbox-wake: when a child run reaches a terminal state and the event
	// carries a homeConversationId in its runtimeMetadata, notify the parent
	// KernelDO so it can inject a synthetic parent turn. Fail-soft.
	if (
		input.runId &&
		(input.kind === "run.completed" ||
			input.kind === "run.failed" ||
			input.kind === "run.canceled")
	) {
		const runtimeMeta = nonNullRecord(input.runtime?.metadata) ?? {};
		const homeConversationId =
			typeof runtimeMeta.homeConversationId === "string" &&
			runtimeMeta.homeConversationId.length > 0
				? runtimeMeta.homeConversationId
				: null;
		let resolvedHomeConversationId = homeConversationId;
		// Fallback: terminal events don't carry homeConversationId in their
		// runtimeMetadata (only message.received does). Direct delegations keep
		// the child id in kernel_runtime_runs.childRunId; multi-tedi plans keep
		// it in metadata.homePlan.assignments. Resolve both shapes so every
		// terminal plan branch durably enters kernel_wake_queue.
		if (!resolvedHomeConversationId) {
			// This lookup is the ONLY chance to queue the parent wake for this
			// terminal event — a transient D1 miss here used to strand the
			// parent run with final_synthesis_missing (the reconcile sweeps
			// only re-drive rows already in kernel_wake_queue). Bounded retry
			// before giving up.
			for (let lookupAttempt = 0; lookupAttempt < 3; lookupAttempt += 1) {
				if (lookupAttempt > 0) {
					await sleep(50 + Math.floor(Math.random() * 50));
				}
				try {
					const directParent = await findDirectKernelParentRun(context.db, {
						organizationId: tedi.organizationId,
						childRunId: input.runId,
					});
					const parentRow =
						directParent ??
						(
							await listRecentKernelRunsForOrganization(context.db, {
								organizationId: tedi.organizationId,
								limit: 200,
							})
						).find((row) =>
							readOptionalHomePlanFromRun(row)?.assignments.some(
								(assignment) => assignment.childRunId === input.runId,
							),
						);
					if (parentRow?.conversationId) {
						resolvedHomeConversationId = parentRow.conversationId;
					}
					break;
				} catch (error) {
					console.warn(
						"[cognitiveRuntime.recordEvent] inbox-wake parent lookup failed",
						{
							attempt: lookupAttempt + 1,
							exception: safeExceptionTopology(error),
						},
					);
				}
			}
		}
		if (resolvedHomeConversationId) {
			// Resolve organizationId for the parent org (from the same tedi row
			// already loaded above — the child and parent must be same-org).
			const childStatus =
				input.kind === "run.completed"
					? ("completed" as const)
					: input.kind === "run.failed"
						? ("failed" as const)
						: ("canceled" as const);
			const notifyPromise = notifyKernelChildComplete(context, {
				childRunId: input.runId,
				childStatus,
				childOrganizationId: tedi.organizationId,
				parentOrganizationId: tedi.organizationId,
				parentConversationId: resolvedHomeConversationId,
			}).catch((error) => {
				console.warn(
					"[cognitiveRuntime.recordEvent] inbox-wake notify failed",
					{ exception: safeExceptionTopology(error) },
				);
			});
			if (context.waitUntil) {
				context.waitUntil(notifyPromise);
			} else {
				// No waitUntil (test/direct contexts): the optional chain used to
				// DROP the wake entirely. Await it — this is the parent's only
				// live wake signal.
				await notifyPromise;
			}
		}
	}
	if (
		input.runId &&
		(input.kind === "approval.requested" || input.kind === "approval.resolved")
	) {
		const runtimeMeta = nonNullRecord(input.runtime?.metadata) ?? {};
		const homeConversationId =
			typeof runtimeMeta.homeConversationId === "string" &&
			runtimeMeta.homeConversationId.length > 0
				? runtimeMeta.homeConversationId
				: null;
		const approvalRequestId =
			input.approvalRequestId ??
			optionalString(nonNullRecord(input.payload)?.approvalRequestId);
		if (homeConversationId && approvalRequestId) {
			const notifyPromise = notifyKernelChildApprovalBlock(context, {
				childRunId: input.runId,
				childOrganizationId: tedi.organizationId,
				parentOrganizationId: tedi.organizationId,
				parentConversationId: homeConversationId,
				approvalRequestId,
				delegatedTediId: input.tediId,
				blocked: input.kind === "approval.requested",
			}).catch((error) => {
				console.warn(
					"[cognitiveRuntime.recordEvent] child approval mirror failed",
					{ exception: safeExceptionTopology(error) },
				);
			});
			if (context.waitUntil) {
				context.waitUntil(notifyPromise);
			} else {
				await notifyPromise;
			}
		}
	}
	return finish(event);
}
