import { approvalPayloadForViewer } from "../../../services/approval-result-privacy";
import type { BaseContext } from "../../orpc";
import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import {
	RUNTIME_CONTROL_ID_RE,
	canonicalizeAgentSessionKey,
} from "@tedix/api-contract/utils/runtime-identity";
import type {
	TediApprovalRequestRow,
	TediArtifactRow,
} from "@tedix/db/queries/cognitive-runtime";
import type { TediRuntimeEventRow } from "@tedix/db/queries/tedi-runtime-event-writes";
import {
	type TediArtifact,
	type TediApprovalRequest as TediRuntimeApprovalRequest,
	type TediRuntimeEvent,
	type TediRuntimeRef,
} from "@tedix/api-contract/schemas/cognitive-runtime";
import { bodyExecutionUsageFromRecord } from "@tedix/api-contract/utils/body-execution-result";
import { runtimeApprovalReviewSemantics } from "@tedix/api-contract/utils/runtime-approval-authority";
import { optionalString } from "@tedix/worker-kit/text";

export const DEFAULT_CONVERSATION_ID = "agent:main:main";

export function normalizeTediConversationId(value: string | undefined): string {
	const trimmed = value?.trim();
	if (!trimmed) return DEFAULT_CONVERSATION_ID;
	if (trimmed.toLowerCase().startsWith("agent:")) {
		return canonicalizeAgentSessionKey({
			value: trimmed,
			controlIdPattern: RUNTIME_CONTROL_ID_RE,
			errorLabel: "cognitive runtime",
		});
	}
	if (trimmed.startsWith("hook:")) {
		return trimmed;
	}
	const segment =
		trimmed.replace(/[^A-Za-z0-9_.:-]+/g, "-").replace(/^-+|-+$/g, "") ||
		"main";
	return `agent:main:${segment}`;
}

export function normalizeTediConversationIdForRead(value: string): string {
	const trimmed = value.trim();
	if (trimmed.toLowerCase().startsWith("agent:")) {
		return canonicalizeAgentSessionKey({
			value: trimmed,
			controlIdPattern: RUNTIME_CONTROL_ID_RE,
			errorLabel: "cognitive runtime",
		});
	}
	return trimmed;
}

/**
 * Short-TTL cache for a tedi's runtime backend. `runtime_kind` is effectively
 * stable, so a tiny TTL
 * is plenty and keeps the background cognitive-event emits off a per-write D1
 * read. An ≤5min stale label right after an upgrade is acceptable — this is an
 * observability tag, not an authorization decision.
 */

export /**
 * Short-TTL cache for a tedi's runtime backend. `runtime_kind` is effectively
 * stable, so a tiny TTL
 * is plenty and keeps the background cognitive-event emits off a per-write D1
 * read. An ≤5min stale label right after an upgrade is acceptable — this is an
 * observability tag, not an authorization decision.
 */
const runtimeBackendCache = new Map<
	string,
	{
		backend: TediRuntimeRef["backend"];
		expiresAt: number;
	}
>();

export const RUNTIME_BACKEND_TTL_MS = 5 * 60_000;

/**
 * Resolve the originating runtime backend for a tedi. All tedis run on the
 * Agent runtime (Cloudflare Agents), so this always returns "cloudflare-agents".
 * The cache is retained so call-sites are unchanged.
 */

/**
 * Resolve the originating runtime backend for a tedi. All tedis run on the
 * Agent runtime (Cloudflare Agents), so this always returns "cloudflare-agents".
 * The cache is retained so call-sites are unchanged.
 */
export async function resolveTediRuntimeBackend(
	_context: BaseContext,
	tediId: string,
): Promise<TediRuntimeRef["backend"]> {
	const now = Date.now();
	const cached = runtimeBackendCache.get(tediId);
	if (cached && cached.expiresAt > now) return cached.backend;
	const backend = "cloudflare-agents" as const;
	runtimeBackendCache.set(tediId, {
		backend,
		expiresAt: now + RUNTIME_BACKEND_TTL_MS,
	});
	return backend;
}

export function nonNullRecord(
	value: unknown,
): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	return value as Record<string, unknown>;
}

export function jsonObjectArray(
	value: unknown,
): Array<Record<string, JsonValue>> | undefined {
	const parsed = JsonValueSchema.safeParse(value);
	if (!parsed.success || !Array.isArray(parsed.data)) return undefined;
	const records: Array<Record<string, JsonValue>> = [];
	for (const item of parsed.data) {
		if (item === null || typeof item !== "object" || Array.isArray(item)) {
			return undefined;
		}
		records.push(item);
	}
	return records;
}

export function numberFromPayload(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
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

export function normalizeRuntimeRef(row: {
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

export function normalizeRuntimeEvent(
	row: TediRuntimeEventRow,
): TediRuntimeEvent {
	const payload = nonNullRecord(row.payload);
	// Promote the canonical token usage out of the raw payload JSON into the
	// typed `usage` field. Writers (isolate step.completed / kernel turn events)
	// stash usage under `payload.usage`; the projector applies the null-absent
	// invariant and returns undefined when the event carries no usage, so the
	// field stays optional and no storage migration is needed.
	const usage = bodyExecutionUsageFromRecord(payload?.usage) ?? undefined;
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
		payload,
		...(usage
			? {
					usage,
				}
			: {}),
		runtime: normalizeRuntimeRef(row),
		createdAt: row.createdAt,
	};
}

export function normalizeApprovalStatus(
	status: string,
): TediRuntimeApprovalRequest["status"] {
	return status === "cancelled"
		? "canceled"
		: (status as TediRuntimeApprovalRequest["status"]);
}

export function normalizeApprovalRequest(
	row: TediApprovalRequestRow,
	context: BaseContext,
): TediRuntimeApprovalRequest {
	const payload = approvalPayloadForViewer(context, row);
	const title =
		optionalString(payload.title) ??
		optionalString(payload.name) ??
		row.actionType;
	return {
		id: row.id,
		tediId: row.tediId,
		actionType: row.actionType,
		title,
		description: row.description,
		payload,
		status: normalizeApprovalStatus(row.status),
		requestedBy: optionalString(payload.requestedBy) ?? null,
		resolvedBy: row.resolvedBy,
		resolution: row.resolution,
		expiresAt: row.expiresAt,
		createdAt: row.createdAt,
		resolvedAt: row.resolvedAt,
		metadata: {
			source: "tedi_approval_requests",
			workflowId: row.workflowId,
			orgId: row.orgId,
			review: runtimeApprovalReviewSemantics({
				id: row.id,
				tediId: row.tediId,
				actionType: row.actionType,
				description: row.description,
				payload,
				status: row.status,
				expiresAt: row.expiresAt,
				workflowId: row.workflowId,
			}),
		},
	};
}

export function normalizeArtifact(
	row: TediArtifactRow,
	options: { exposePrivateRuntimeLocation?: boolean } = {},
): TediArtifact {
	const privateRuntime = row.accessClassification === "runtime_private";
	const hidePrivate = privateRuntime && !options.exposePrivateRuntimeLocation;
	return {
		id: row.id,
		tediId: row.tediId,
		conversationId: row.conversationId ?? undefined,
		runId: row.runId ?? undefined,
		messageId: row.messageId ?? undefined,
		kind: row.kind,
		name: row.name,
		mimeType: row.mimeType ?? null,
		uri: hidePrivate ? undefined : (row.uri ?? undefined),
		sizeBytes: row.sizeBytes ?? null,
		metadata: privateRuntime ? undefined : nonNullRecord(row.metadata),
		accessClassification: row.accessClassification,
		createdAt: row.createdAt,
	};
}

export function approvalAuditActor(input: BaseContext): {
	actorId: string;
	actorType: "api_key" | "m2m" | "service" | "tedi" | "user";
} {
	if (input.user?.sub)
		return {
			actorId: input.user.sub,
			actorType: "user",
		};
	if (input.tediId)
		return {
			actorId: input.tediId,
			actorType: "tedi",
		};
	if (input.apiKey?.id)
		return {
			actorId: input.apiKey.id,
			actorType: "api_key",
		};
	if (input.serviceAccount?.clientId) {
		return {
			actorId: input.serviceAccount.clientId,
			actorType: "m2m",
		};
	}
	return {
		actorId: input.authType ?? "system",
		actorType:
			input.authType === "m2m"
				? "m2m"
				: input.authType === "apikey"
					? "api_key"
					: "service",
	};
}

/** A completion can carry the same text in several provider payload shapes. */
export function projectCompletionPayload(
	payload: Record<string, unknown> | undefined,
	project: (text: string) => string,
): Record<string, unknown> {
	const walk = (value: unknown): unknown => {
		if (typeof value === "string") return project(value);
		if (typeof value === "number") {
			const text = String(value);
			const kept = project(text);
			return kept === text ? value : kept;
		}
		if (Array.isArray(value)) return value.map(walk);
		const record = nonNullRecord(value);
		return record
			? Object.fromEntries(
					Object.entries(record).map(([key, item]) => [key, walk(item)]),
				)
			: value;
	};
	return {
		...Object.fromEntries(
			Object.entries(payload ?? {}).map(([key, value]) => [
				key,
				["content", "text", "message", "data"].includes(key)
					? walk(value)
					: value,
			]),
		),
		billingFiguresProjected: true,
	};
}
