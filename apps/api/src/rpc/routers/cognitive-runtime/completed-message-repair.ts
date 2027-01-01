import { toJsonRecord } from "@tedix/db/utils/json";
import { requireOrgId } from "../../org-scope";
import type { BaseContext } from "../../orpc";
import {
	listTediRuntimeEventsForRouter,
	MAX_TEDI_RUNTIME_EVENT_READ_LIMIT,
} from "@tedix/db/queries/tedi-runtime-events";
import {
	type TediRuntimeEventRow,
	updateTediRuntimeEventPayload,
} from "@tedix/db/queries/tedi-runtime-event-writes";
import { listTediRunConversationHints } from "@tedix/db/queries/tedi-conversations";
import type {
	TediRuntimeEvent,
	TediRuntimeRef,
} from "@tedix/api-contract/schemas/cognitive-runtime";
import { bestRuntimeText } from "@tedix/api-contract/utils/runtime-events";
import { findRuntimeEventRow } from "./event-reads";
import { insertRuntimeEvent, nowIso } from "./events-policy";
import {
	normalizeRuntimeEvent,
	nonNullRecord,
	projectCompletionPayload,
} from "./runtime-event-normalize";
import {
	type AssembledCompletion,
	assembleCompletedContentFromDeltas,
} from "./recovery-artifacts";
import { optionalString } from "@tedix/worker-kit/text";

import { completionTextProjection } from "../kernel/child-run-event-result";

const MAX_PROMOTION_DELTAS = 2_000;

export async function findCompletedMessageForRun(
	context: BaseContext,
	input: {
		at?: string;
		conversationId?: string;
		runId?: string;
		tediId: string;
	},
): Promise<TediRuntimeEvent | null> {
	if (!input.runId) return null;
	const row = await findRuntimeEventRow(context, {
		at: input.at,
		conversationId: input.conversationId,
		kind: "message.completed",
		runId: input.runId,
		tediId: input.tediId,
	});
	return row ? normalizeRuntimeEvent(row) : null;
}

export async function repairCompletedMessageContent(
	context: BaseContext,
	input: {
		existing: TediRuntimeEvent;
		content: string;
		deltaCount?: number;
		mode?: AssembledCompletion["mode"] | "runtime-completed";
		sourceEventId?: string;
		sourceDeltaEventId?: string;
		sourcePayload?: Record<string, unknown>;
	},
): Promise<TediRuntimeEvent> {
	const existingPayload = nonNullRecord(input.existing.payload) ?? {};
	const existingContent =
		bestRuntimeText(
			input.existing.delta,
			existingPayload.content,
			existingPayload.text,
			existingPayload.message,
			existingPayload.data,
		) ?? "";
	if (!input.content) return input.existing;
	const organizationId = requireOrgId(context);
	const project =
		input.existing.runId && input.sourcePayload?.role !== "user"
			? await completionTextProjection(context, {
					organizationId,
					tediId: input.existing.tediId,
					runId: input.existing.runId,
					createdAt: input.existing.createdAt,
				})
			: undefined;
	if (
		(project?.(input.content) ?? input.content).length <= existingContent.length
	)
		return input.existing;
	const payload = {
		...existingPayload,
		...input.sourcePayload,
		role: optionalString(input.sourcePayload?.role) ?? "assistant",
		content: input.content,
		...(input.deltaCount !== undefined
			? {
					deltaCount: input.deltaCount,
				}
			: {}),
		...(input.mode
			? {
					assemblyMode: input.mode,
				}
			: {}),
		...(input.sourceDeltaEventId
			? {
					sourceDeltaEventId: input.sourceDeltaEventId,
				}
			: {}),
		...(input.sourceEventId
			? {
					sourceEventId: input.sourceEventId,
				}
			: {}),
		repairedCompletedEventId: input.existing.id,
		repairedAt: nowIso(),
	};
	const row = await updateTediRuntimeEventPayload(context.db, {
		organizationId,
		id: input.existing.id,
		payload: toJsonRecord(
			project ? projectCompletionPayload(payload, project) : payload,
		),
	});
	return row ? normalizeRuntimeEvent(row) : input.existing;
}

export async function resolveConversationIdForRun(
	context: BaseContext,
	input: {
		fallbackConversationId?: string;
		runId?: string;
		tediId: string;
	},
): Promise<string | undefined> {
	if (input.fallbackConversationId) return input.fallbackConversationId;
	if (!input.runId) return undefined;
	const rows = await listTediRunConversationHints(context.db, {
		organizationId: requireOrgId(context),
		tediId: input.tediId,
		runId: input.runId,
		limit: 50,
	});
	return (
		rows.find(
			(row) =>
				row.conversationId &&
				(row.kind === "message.received" ||
					row.kind === "run.started" ||
					row.kind === "conversation.updated"),
		)?.conversationId ??
		rows.find((row) => row.conversationId)?.conversationId ??
		undefined
	);
}

export async function promoteLatestDeltaToCompletedMessage(
	context: BaseContext,
	input: {
		completedAt?: string;
		conversationId?: string;
		organizationId: string;
		runId?: string;
		runtimeBackend: TediRuntimeRef["backend"];
		tediId: string;
		triggerEventId: string;
	},
): Promise<TediRuntimeEvent | null> {
	if (!input.runId) return null;
	const conversationId = await resolveConversationIdForRun(context, {
		fallbackConversationId: input.conversationId,
		runId: input.runId,
		tediId: input.tediId,
	});
	if (!conversationId) return null;
	let completedAt = input.completedAt;
	if (!completedAt) {
		const completedRuns = await listTediRuntimeEventsForRouter(context.db, {
			organizationId: requireOrgId(context),
			tediId: input.tediId,
			runId: input.runId,
			kind: "run.completed",
			order: "desc",
			limit: 1,
		});
		if (!completedRuns[0]) return null;
		completedAt = completedRuns[0].createdAt;
	}
	const deltaQuery = {
		organizationId: requireOrgId(context),
		tediId: input.tediId,
		runId: input.runId,
		kind: "message.delta",
		order: "desc",
	} as const;
	// Read newest first to use the `before` cursor, then assemble oldest first.
	const deltas: TediRuntimeEventRow[] = [];
	while (deltas.length < MAX_PROMOTION_DELTAS) {
		const limit = Math.min(
			MAX_TEDI_RUNTIME_EVENT_READ_LIMIT,
			MAX_PROMOTION_DELTAS - deltas.length,
		);
		const page = await listTediRuntimeEventsForRouter(context.db, {
			...deltaQuery,
			before: deltas.at(-1),
			limit,
		});
		deltas.push(...page);
		if (page.length < limit) break;
	}
	if (deltas.length >= MAX_PROMOTION_DELTAS) {
		console.warn(
			"[cognitiveRuntime.recordEvent] skipped completed message promotion at delta limit",
			{ runId: input.runId, tediId: input.tediId, deltaCount: deltas.length },
		);
		return null;
	}
	if (deltas.length === 0) return null;
	const {
		content: bestContent,
		sourceRow: bestRow,
		mode,
	} = assembleCompletedContentFromDeltas(deltas.reverse());
	if (!bestContent || !bestRow) return null;
	const existing = await findCompletedMessageForRun(context, {
		at: completedAt,
		conversationId,
		runId: input.runId,
		tediId: input.tediId,
	});
	if (existing) {
		return repairCompletedMessageContent(context, {
			existing,
			content: bestContent,
			deltaCount: deltas.length,
			mode,
			sourceDeltaEventId: bestRow.id,
		});
	}
	return insertRuntimeEvent(context, {
		organizationId: input.organizationId,
		tediId: input.tediId,
		kind: "message.completed",
		conversationId,
		runId: input.runId,
		messageId: bestRow?.messageId ?? `assistant:${input.runId}`,
		payload: {
			role: "assistant",
			content: bestContent,
			sourceDeltaEventId: bestRow?.id,
			deltaCount: deltas.length,
			assemblyMode: mode,
		},
		runtimeBackend: input.runtimeBackend,
		runtimeExternalId: input.runId,
		runtimeMetadata: {
			source: "cognitiveRuntime.deltaCompletionPromotion",
			triggerEventId: input.triggerEventId,
		},
		createdAt: completedAt,
	});
}
