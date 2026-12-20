import { and, eq, isNull, or } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { chatDispatchIdempotency as schemaChatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import { kernelRuntimeRuns as schemaKernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { prefixedColumns } from "../utils/select";
import type { KernelRuntimeRunRow } from "./cognitive-runtime";

export async function upsertChatDispatchIdempotency(
	db: DbClient,
	input: typeof schemaChatDispatchIdempotency.$inferInsert,
): Promise<void> {
	const chatDispatchIdempotency = coreTable(db, schemaChatDispatchIdempotency);
	await db
		.insert(chatDispatchIdempotency)
		.values(input)
		.onConflictDoNothing({ target: chatDispatchIdempotency.idempotencyKey });
}

export async function updateChatDispatchRunId(
	db: DbClient,
	input: { idempotencyKey: string; runId: string; mappedAt: string },
): Promise<void> {
	const chatDispatchIdempotency = coreTable(db, schemaChatDispatchIdempotency);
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
	const table = coreTable(db, schemaChatDispatchIdempotency);
	const rows = await db
		.insert(table)
		.values(input)
		.onConflictDoUpdate({
			target: table.idempotencyKey,
			set: { runId: input.runId, mappedAt: input.mappedAt },
			setWhere: and(
				or(
					isNull(table.organizationId),
					eq(table.organizationId, input.organizationId),
				),
				eq(table.tediId, input.tediId),
				or(isNull(table.runId), eq(table.runId, input.runId)),
			),
		})
		.returning({ idempotencyKey: table.idempotencyKey });
	return rows.length > 0;
}

export async function findDirectKernelParentRun(
	db: DbClient,
	input: { organizationId: string; childRunId: string },
): Promise<KernelRuntimeRunRow | null> {
	const kernelRuntimeRuns = coreTable(db, schemaKernelRuntimeRuns);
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
	const chatDispatchIdempotency = coreTable(db, schemaChatDispatchIdempotency);
	const [row] = await db
		.select()
		.from(chatDispatchIdempotency)
		.where(eq(chatDispatchIdempotency.idempotencyKey, idempotencyKey))
		.limit(1);
	return row;
}
