import { patchOldestQueuedDispatchRunId } from "@tedix/db/queries/cognitive-runtime";
import { upsertChatDispatchIdempotency } from "@tedix/db/queries/chat-dispatch";
import { nowIso, serviceAuthed } from "./events-policy";

export const writeDispatchIdempotencyRoute =
	serviceAuthed.writeDispatchIdempotency.handler(async ({ context, input }) => {
		await upsertChatDispatchIdempotency(context.db, {
			idempotencyKey: input.idempotencyKey,
			tediId: input.tediId,
			organizationId: input.organizationId ?? null,
			conversationId: input.conversationId,
			status: input.status ?? "queued",
			createdAt: nowIso(),
		});
		return {
			ok: true,
		};
	});

export const patchDispatchIdempotencyRoute =
	serviceAuthed.patchDispatchIdempotency.handler(async ({ context, input }) => {
		const cutoff = new Date(Date.now() - 5 * 60_000).toISOString();
		const matched = await patchOldestQueuedDispatchRunId(context.db, {
			tediId: input.tediId,
			conversationId: input.conversationId,
			runId: input.runId,
			cutoff,
			mappedAt: nowIso(),
		});
		return {
			ok: true,
			matched,
		};
	});
