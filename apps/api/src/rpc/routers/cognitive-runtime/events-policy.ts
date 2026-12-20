import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { withServiceAuth } from "../../service-auth";
import {
	DEFAULT_COGNITIVE_RUNTIME_BACKEND,
	buildTediRuntimeEvent,
} from "@tedix/api-contract/utils/runtime-events";
import {
	type TediRuntimeEventInsert,
	type TediRuntimeEventKind,
	getTediRuntimeEventById,
	insertTediRuntimeEvent,
} from "@tedix/db/queries/tedi-runtime-events";
import {
	type TediRuntimeEvent,
	type TediRuntimeRef,
} from "@tedix/api-contract/schemas/cognitive-runtime";
import { type TediRuntimeHealth } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import {
	advanceSubmissionPhase,
	stampInputApplied,
} from "@tedix/db/queries/runtime-submissions/phase-transitions";
import { cognitiveRuntimeContract } from "@tedix/api-contract/contracts/cognitive-runtime";
import { updateTediRuntimeActivity } from "@tedix/db/queries/tedis";
import {
	requireTediAccess as requireTediAccessUnderPolicy,
	type TediAccessPolicy,
} from "../../tedi-access";
import { implement } from "@orpc/server";
import {
	kernelSubmissionId,
	recordTediSubmissionStarted,
	runEventKindToSubmissionOutcome,
	settleTediSubmission,
} from "../../../kernel/runtime-submission-bridge";
import { toJsonRecord } from "@tedix/db/utils/json";
import { findRuntimeEventRow } from "./event-reads";
import {
	nonNullRecord,
	normalizeRuntimeEvent,
	stringFromPayload,
} from "./runtime-event-normalize";

export const PLATFORM_OPERATOR_MCP_APP_SLUG = "tedix-unified";

export type RuntimeEventKindDbCoversContract =
	TediRuntimeEvent["kind"] extends TediRuntimeEventInsert["kind"]
		? true
		: never;

export const runtimeEventKindDbCoversContract: RuntimeEventKindDbCoversContract = true;

void runtimeEventKindDbCoversContract;

export const cognitiveRuntimeOs = implement(
	cognitiveRuntimeContract,
).$context<BaseContext>();

export const authed = cognitiveRuntimeOs.use(withAuth);

export const serviceAuthed = cognitiveRuntimeOs.use(withServiceAuth);

export const DEFAULT_RUNTIME_BACKEND = DEFAULT_COGNITIVE_RUNTIME_BACKEND;

export function nowIso() {
	return new Date().toISOString();
}

export const WORKSTATION_EGRESS_EVENT_KINDS = new Set([
	"workstation.egress.allow",
	"workstation.egress.deny",
]);

export function isWorkstationEgressEventKind(kind: string): boolean {
	return WORKSTATION_EGRESS_EVENT_KINDS.has(kind);
}

/**
 * A tedi reaches only itself and its organization must own the target, unless
 * the caller is a platform principal or the trusted operator MCP host app.
 */
export const COGNITIVE_RUNTIME_TEDI_ACCESS: TediAccessPolicy = {
	scope: "principal",
	tediIdentity: "self-or-platform",
	platformAuthority: "platform-principal",
	platformOperatorMcpAppSlug: PLATFORM_OPERATOR_MCP_APP_SLUG,
};

export function requireTediAccess(context: BaseContext, tediId: string) {
	return requireTediAccessUnderPolicy(
		context,
		tediId,
		COGNITIVE_RUNTIME_TEDI_ACCESS,
	);
}

export function isTrustedRuntimeArtifactCaller(
	context: BaseContext,
	tediId: string,
): boolean {
	return (
		context.authType === "service-binding" &&
		context.headers?.get("X-Tedix-Caller") === "brain-bridge" &&
		context.headers?.get("X-Tedix-Caller-Source") === "http-platform-client" &&
		!context.headers?.get("X-Tedix-Mcp-Tool-Id") &&
		(context.tediId === tediId ||
			context.headers?.get("X-Tedix-Tedi-Id") === tediId)
	);
}

/**
 * Health for an ISOLATE tedi. Isolate tedis run as serverless Cloudflare Workers
 * + Durable Objects — they have NO long-lived container and therefore no
 * container heartbeat. The container-shaped {@link healthForTedi} falls through
 * to "degraded" for them (`runtimeStatus` is null), which is wrong: an active
 * isolate tedi is HEALTHY — the platform can always route a request to its DO.
 * Health derives from the tedi's lifecycle `status`, not a container state.
 */
export function healthForIsolateTedi(
	tedi:
		| null
		| undefined
		| {
				status: string | null;
				runtimeState: string | null;
		  },
): TediRuntimeHealth {
	if (!tedi) return "unreachable";
	if (tedi.status === "error") return "degraded";
	if (tedi.status === "provisioning") return "starting";
	if (tedi.status === "paused" || tedi.runtimeState === "archived")
		return "stopped";
	return "healthy";
}

/**
 * Insert a runtime event into the canonical `tedi_runtime_events` ledger.
 *
 * Exported so cognitive write sites in OTHER routers (rationale, skill, memory)
 * can bridge their writes onto the runtime spine — the cognitive-event
 * bridge. Idempotent on the deterministic
 * `runtimeEventId()` via `onConflictDoNothing`, so re-emits are safe.
 */
export async function insertRuntimeEvent(
	context: BaseContext,
	input: {
		id?: string;
		organizationId: string;
		tediId: string;
		kind: TediRuntimeEventKind;
		conversationId?: string;
		runId?: string;
		messageId?: string;
		toolCallId?: string;
		approvalRequestId?: string;
		artifactId?: string;
		sequence?: number;
		delta?: string;
		payload?: Record<string, unknown>;
		runtimeBackend?: TediRuntimeRef["backend"];
		runtimeExternalId?: string;
		runtimeExternalUrl?: string;
		runtimeMetadata?: Record<string, unknown>;
		createdAt?: string;
	},
	timings?: { idempotencyReadMs: number; insertMs: number },
): Promise<TediRuntimeEvent> {
	const createdAt = input.createdAt ?? nowIso();
	const runtimeBackend = input.runtimeBackend ?? DEFAULT_RUNTIME_BACKEND;
	// Dedup guard: only one `message.completed` per (tediId, runId) is allowed
	// in the canonical ledger. Two emission paths can both reach this point —
	// the `recordEvent` handler when a runtime posts a real terminal frame, and
	// `promoteLatestDeltaToCompletedMessage` when `run.completed` arrives
	// before a real `message.completed`. Both have their own pre-check, but a
	// race (concurrent writes, or any future caller) can still slip past.
	// Catch it here, at the single insert boundary, so the ledger never grows
	// duplicate `message.completed` rows that corrupt analytics/replay/audit.
	if (input.kind === "message.completed" && input.runId) {
		const lookupStartedAt = Date.now();
		const existing = await findRuntimeEventRow(context, {
			at: createdAt,
			conversationId: input.conversationId,
			kind: "message.completed",
			runId: input.runId,
			tediId: input.tediId,
		});
		if (timings) timings.idempotencyReadMs += Date.now() - lookupStartedAt;
		if (existing) return normalizeRuntimeEvent(existing);
	}
	// Dedup guard: only one row per (tediId, runId, kind) is allowed for the run
	// lifecycle kinds. Independent writers can post lifecycle events for the
	// same run with DIFFERENT canonical event ids (so the `onConflictDoNothing`
	// id-uniqueness gate never fires):
	//   1. The API enqueue path pre-records `run.started` under the caller's
	//      stable dispatch id (source: os.chat / MCP).
	//   2. A resident runtime event bridge posts lifecycle events with id prefix
	//      `runtime-agent:` (source:
	//      tedix-context-agent-event-subscription).
	//   3. Tedix OS-browser sessions mirror gateway WS frames through the
	//      `/api/chat/runtime-event` action with id prefix `runtime:event:agent:`
	//      (Track G's skip-list only covers `recordGatewayRuntimeEvent`, NOT the
	//      Tedix OS-mirror path).
	// Skip-listing the gateway-ws-proxy path alone isn't enough because the IDs
	// differ across writers and id-uniqueness can't catch them. Catch at the
	// single insert boundary so the ledger holds exactly one row per (tedi, run,
	// lifecycle-kind), regardless of how many writers race.
	if (
		input.runId &&
		(input.kind === "run.started" ||
			input.kind === "run.completed" ||
			input.kind === "run.failed" ||
			input.kind === "run.canceled")
	) {
		const lookupStartedAt = Date.now();
		const existing = await findRuntimeEventRow(context, {
			at: createdAt,
			conversationId: input.conversationId,
			kind: input.kind,
			runId: input.runId,
			tediId: input.tediId,
		});
		if (timings) timings.idempotencyReadMs += Date.now() - lookupStartedAt;
		if (existing) return normalizeRuntimeEvent(existing);
	}
	const event = buildTediRuntimeEvent({
		id: input.id,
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
		runtimeExternalId: input.runtimeExternalId,
		runtimeExternalUrl: input.runtimeExternalUrl,
		runtimeMetadata: input.runtimeMetadata,
		createdAt,
	});
	const insertStartedAt = Date.now();
	const inserted = await insertTediRuntimeEvent(context.db, {
		id: event.id,
		organizationId: input.organizationId,
		tediId: event.tediId,
		kind: event.kind,
		conversationId: event.conversationId,
		runId: event.runId,
		messageId: event.messageId,
		toolCallId: event.toolCallId,
		approvalRequestId: event.approvalRequestId,
		artifactId: event.artifactId,
		sequence: event.sequence,
		delta: event.delta,
		payload:
			event.payload === undefined ? undefined : toJsonRecord(event.payload),
		runtimeBackend: event.runtime?.backend ?? runtimeBackend,
		runtimeExternalId: event.runtime?.externalId,
		runtimeExternalUrl: event.runtime?.externalUrl,
		runtimeMetadata:
			event.runtime?.metadata === undefined
				? undefined
				: toJsonRecord(event.runtime.metadata),
		traceId:
			typeof input.runtimeMetadata?.traceId === "string"
				? input.runtimeMetadata.traceId
				: undefined,
		createdAt: event.createdAt,
	});
	if (timings) timings.insertMs += Date.now() - insertStartedAt;
	if (inserted) {
		try {
			await updateTediRuntimeActivity(context.db, input.tediId, createdAt, {
				heartbeat: input.kind === "runtime.health_changed",
			});
		} catch (error) {
			console.warn("[tedi] runtime activity update failed", {
				tediId: input.tediId,
				runId: input.runId,
				kind: input.kind,
				exception: safeExceptionTopology(error),
			});
		}
		// Durable submission ledger (tedi subject): admit on run.started, settle
		// exactly-once on a terminal run event. Fires once per lifecycle kind (the
		// dedup guards above return before a re-insert reaches here). Fail-soft.
		if (input.runId) {
			if (input.kind === "run.started") {
				await recordTediSubmissionStarted(context.db, {
					tediId: input.tediId,
					runId: input.runId,
					organizationId: input.organizationId,
					conversationId: input.conversationId,
					runtimeBackend,
				});
				// Recovery-hardening: stamp inputAppliedAt and advance phase to
				// "provider_started" exactly once (both are CAS-guarded; re-sends are
				// inert). Fail-soft — never throw into or block the event insert.
				try {
					const submissionId = kernelSubmissionId(input.runId);
					await advanceSubmissionPhase(context.db, {
						submissionId,
						organizationId: input.organizationId,
						phase: "provider_started",
					});
					await stampInputApplied(context.db, {
						submissionId,
						organizationId: input.organizationId,
						appliedAtIso: createdAt,
					});
				} catch (phaseErr) {
					console.warn("[tedi] phase/stamp failed on run.started", {
						runId: input.runId,
						exception: safeExceptionTopology(phaseErr),
					});
				}
			} else {
				// Recovery-hardening: advance phase to "tool_request_recorded" on the
				// first tool or step event (monotonic CAS — no-op if already at a higher
				// phase). Fail-soft.
				if (
					input.kind === "tool.started" ||
					input.kind === "tool.completed" ||
					input.kind === "step.completed"
				) {
					try {
						await advanceSubmissionPhase(context.db, {
							submissionId: kernelSubmissionId(input.runId),
							organizationId: input.organizationId,
							phase: "tool_request_recorded",
						});
					} catch (phaseErr) {
						console.warn("[tedi] phase advance failed", {
							runId: input.runId,
							exception: safeExceptionTopology(phaseErr),
						});
					}
				}
				const tediOutcome = runEventKindToSubmissionOutcome(input.kind);
				if (tediOutcome) {
					await settleTediSubmission(context.db, {
						runId: input.runId,
						organizationId: input.organizationId,
						outcome: tediOutcome,
					});
				}
			}
		}
		return normalizeRuntimeEvent(inserted);
	}
	const lookupStartedAt = Date.now();
	const existing = await getTediRuntimeEventById(
		context.db,
		{ organizationId: input.organizationId },
		event.id,
	);
	if (timings) timings.idempotencyReadMs += Date.now() - lookupStartedAt;
	if (existing) return normalizeRuntimeEvent(existing);
	throw createError(
		ErrorCodes.CONFLICT,
		"Runtime event insert was ignored and no existing event was found",
	);
}

export function workstationFromEgressEvent(event: TediRuntimeEvent) {
	const payload = nonNullRecord(event.payload) ?? {};
	const runtimeMetadata = nonNullRecord(event.runtime?.metadata) ?? {};
	const profileId =
		stringFromPayload(payload.profileId) ??
		stringFromPayload(runtimeMetadata.profileId);
	const workstationId =
		stringFromPayload(payload.workstationId) ??
		stringFromPayload(runtimeMetadata.workstationId) ??
		stringFromPayload(event.runtime?.externalId);
	if (profileId !== "general" || !workstationId) return null;
	return {
		profileId: "general" as const,
		workstationId,
		leaseId:
			stringFromPayload(payload.leaseId) ??
			stringFromPayload(runtimeMetadata.leaseId) ??
			null,
		sessionId:
			stringFromPayload(payload.sessionId) ??
			stringFromPayload(runtimeMetadata.sessionId) ??
			null,
		participantIds: [event.tediId],
	};
}
