import { and, eq, isNull, or } from "drizzle-orm";
import type { DbClient } from "../client";

import type { DbQueryClient } from "../query-client";

import { prefixedColumns } from "../utils/select";
import type { KernelRuntimeRunRow } from "./cognitive-runtime";
import {
	chatDispatchIdempotency,
	kernelRuntimeRuns,
} from "../schema-pg/tables/kernel";

export async function upsertChatDispatchIdempotency(
	db: DbClient,
	input: typeof chatDispatchIdempotency.$inferInsert,
): Promise<void> {
	await db
		.insert(chatDispatchIdempotency)
		.values(input)
		.onConflictDoNothing({ target: chatDispatchIdempotency.idempotencyKey });
}

export async function updateChatDispatchRunId(
	db: DbClient,
	input: { idempotencyKey: string; runId: string; mappedAt: string },
): Promise<void> {
	await db
		.update(chatDispatchIdempotency)
		.set({ runId: input.runId, mappedAt: input.mappedAt })
		.where(eq(chatDispatchIdempotency.idempotencyKey, input.idempotencyKey));
}

/** Preserve a predicted mapping even if the initial idempotency insert failed. */
export async function preserveChatDispatchRunId(
	db: DbClient,
	input: {
		idempotencyKey: string;
		tediId: string;
		organizationId: string;
		conversationId: string;
		runId: string;
		createdAt: string;
		mappedAt: string;
	},
): Promise<boolean> {
	const rows = await db
		.insert(chatDispatchIdempotency)
		.values(input)
		.onConflictDoUpdate({
			target: chatDispatchIdempotency.idempotencyKey,
			set: { runId: input.runId, mappedAt: input.mappedAt },
			setWhere: and(
				or(
					isNull(chatDispatchIdempotency.organizationId),
					eq(chatDispatchIdempotency.organizationId, input.organizationId),
				),
				eq(chatDispatchIdempotency.tediId, input.tediId),
				or(
					isNull(chatDispatchIdempotency.runId),
					eq(chatDispatchIdempotency.runId, input.runId),
				),
			),
		})
		.returning({ idempotencyKey: chatDispatchIdempotency.idempotencyKey });
	return rows.length > 0;
}

export async function findDirectKernelParentRun(
	db: DbClient,
	input: { organizationId: string; childRunId: string },
): Promise<KernelRuntimeRunRow | null> {
	const rows = await db
		.select(prefixedColumns(kernelRuntimeRuns, "run"))
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, input.organizationId),
				eq(kernelRuntimeRuns.childRunId, input.childRunId),
			),
		)
		.limit(1);
	return rows.find((row) => row.childRunId === input.childRunId) ?? null;
}

export async function getChatDispatchMappingByIdempotencyKey(
	db: DbQueryClient,
	idempotencyKey: string,
) {
	const [row] = await db
		.select()
		.from(chatDispatchIdempotency)
		.where(eq(chatDispatchIdempotency.idempotencyKey, idempotencyKey))
		.limit(1);
	return row;
}
