import {
	WorkstationOperationLockSchema,
	WorkstationSessionKindSchema,
} from "@tedix/api-contract/schemas/workstation";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import type { Context } from "hono";
import type { AppEnv } from "../../../types";
import {
	WORKSTATION_CONVERSATION_HEADER,
	WORKSTATION_RUN_HEADER,
} from "./constants";
import { stringBodyValue, traceIdFromRequest } from "./shared";
import type {
	WorkstationOperationLockSelection,
	WorkstationProcessContext,
	WorkstationSessionSelection,
} from "./types";

export function processContextFromBody(
	c: Context<AppEnv>,
	body: Record<string, unknown> | null,
	session: WorkstationSessionSelection,
	operationLock: WorkstationOperationLockSelection | null,
	admission: {
		checkoutSha: string | null;
		containerPlacementId: string | null;
	} | null = null,
): WorkstationProcessContext {
	const kernelRunId = stringBodyValue(body, "kernelRunId");
	const headerRunId = c.req.header(WORKSTATION_RUN_HEADER);
	const headerConversationId = c.req.header(WORKSTATION_CONVERSATION_HEADER);
	// These headers exist only on the runtime's internal service-binding hop.
	// A public body, status read, or mismatched run can never assign provenance.
	const trustedConversationId =
		isServiceBinding(c.req.raw.headers) &&
		c.req.header("X-Tedix-Tedi-Id") === c.get("tediConfig").id &&
		kernelRunId &&
		headerRunId === kernelRunId &&
		headerConversationId &&
		headerConversationId.trim() === headerConversationId &&
		headerConversationId.length <= 512
			? headerConversationId
			: null;
	return {
		admittedAt: admission ? new Date().toISOString() : null,
		admittedCheckoutSha: admission?.checkoutSha ?? null,
		admittedContainerPlacementId: admission?.containerPlacementId ?? null,
		conversationId: trustedConversationId,
		kernelRunId,
		leadParticipantId: session.leadParticipantId,
		leaseId: session.leaseId,
		operationLock: operationLock?.kind ?? null,
		operationLockSource: operationLock?.source ?? null,
		participantId: session.participantId,
		participantTediId: session.participantTediId,
		sessionId: session.sessionId,
		sessionKind: session.sessionKind,
		traceBundleId: stringBodyValue(body, "traceBundleId"),
		traceId: traceIdFromRequest(c) ?? stringBodyValue(body, "traceId"),
		workItemId:
			session.leaseBundle?.workstationLease.workItemId ??
			stringBodyValue(body, "workItemId"),
		workAttemptId: session.leaseBundle?.workstationLease.attemptId,
		workstationId: session.workstationId,
	};
}

export function parseWorkstationProcessContext(
	value: string,
): WorkstationProcessContext | null {
	if (!value.trim()) return null;
	try {
		const parsed = JSON.parse(value) as Record<string, unknown>;
		const sessionKind = WorkstationSessionKindSchema.safeParse(
			stringBodyValue(parsed, "sessionKind"),
		);
		const operationLock = WorkstationOperationLockSchema.safeParse(
			stringBodyValue(parsed, "operationLock"),
		);
		const operationLockSource = stringBodyValue(parsed, "operationLockSource");
		return {
			admittedAt: stringBodyValue(parsed, "admittedAt"),
			admittedCheckoutSha: stringBodyValue(parsed, "admittedCheckoutSha"),
			admittedContainerPlacementId: stringBodyValue(
				parsed,
				"admittedContainerPlacementId",
			),
			conversationId: stringBodyValue(parsed, "conversationId"),
			kernelRunId: stringBodyValue(parsed, "kernelRunId"),
			leadParticipantId: stringBodyValue(parsed, "leadParticipantId"),
			leaseId: stringBodyValue(parsed, "leaseId"),
			operationLock: operationLock.success ? operationLock.data : null,
			operationLockSource:
				operationLockSource === "detected" || operationLockSource === "explicit"
					? operationLockSource
					: null,
			participantId: stringBodyValue(parsed, "participantId"),
			participantTediId: stringBodyValue(parsed, "participantTediId"),
			sessionId: stringBodyValue(parsed, "sessionId"),
			sessionKind: sessionKind.success ? sessionKind.data : null,
			traceBundleId: stringBodyValue(parsed, "traceBundleId"),
			traceId: stringBodyValue(parsed, "traceId"),
			workItemId: stringBodyValue(parsed, "workItemId"),
			...(stringBodyValue(parsed, "workAttemptId") && {
				workAttemptId: stringBodyValue(parsed, "workAttemptId"),
			}),
			workstationId: stringBodyValue(parsed, "workstationId"),
		};
	} catch {
		return null;
	}
}

export type WorkstationCorrelation = {
	kernelRunId?: string | null;
	traceBundleId?: string | null;
	workItemId?: string | null;
};

export function workstationCorrelationFromBody(
	body: Record<string, unknown> | null,
): WorkstationCorrelation {
	return {
		kernelRunId: stringBodyValue(body, "kernelRunId"),
		traceBundleId: stringBodyValue(body, "traceBundleId"),
		workItemId: stringBodyValue(body, "workItemId"),
	};
}
