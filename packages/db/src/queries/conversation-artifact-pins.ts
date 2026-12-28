import { and, asc, eq } from "drizzle-orm";

import type { DbQueryClient } from "../query-client";
import { kernelConversationArtifactPins } from "../schema-pg/tables/kernel";

type KernelConversationArtifactPin =
	typeof kernelConversationArtifactPins.$inferSelect;

export class ConversationArtifactPinConflictError extends Error {
	constructor() {
		super(
			"Replay name or artifact revision is already pinned to this conversation",
		);
		this.name = "ConversationArtifactPinConflictError";
	}
}

export async function attachConversationArtifactPin(
	db: DbQueryClient,
	input: typeof kernelConversationArtifactPins.$inferInsert,
): Promise<KernelConversationArtifactPin> {
	const rows = await db
		.insert(kernelConversationArtifactPins)
		.values(input)
		.onConflictDoNothing()
		.returning();
	const row = rows[0];
	if (row) return row;
	const existing = await db
		.select()
		.from(kernelConversationArtifactPins)
		.where(
			and(
				eq(kernelConversationArtifactPins.organizationId, input.organizationId),
				eq(kernelConversationArtifactPins.conversationId, input.conversationId),
				eq(kernelConversationArtifactPins.artifactId, input.artifactId),
				eq(kernelConversationArtifactPins.revisionDigest, input.revisionDigest),
				eq(kernelConversationArtifactPins.replayName, input.replayName),
			),
		)
		.limit(1);
	if (existing[0]) return existing[0];
	throw new ConversationArtifactPinConflictError();
}

export async function listConversationArtifactPins(
	db: DbQueryClient,
	input: { organizationId: string; conversationId: string; limit?: number },
): Promise<KernelConversationArtifactPin[]> {
	const query = db
		.select()
		.from(kernelConversationArtifactPins)
		.where(
			and(
				eq(kernelConversationArtifactPins.organizationId, input.organizationId),
				eq(kernelConversationArtifactPins.conversationId, input.conversationId),
			),
		)
		.orderBy(asc(kernelConversationArtifactPins.replayName));
	return input.limit === undefined ? query : query.limit(input.limit);
}

export async function detachConversationArtifactPin(
	db: DbQueryClient,
	input: { organizationId: string; conversationId: string; pinId: string },
): Promise<KernelConversationArtifactPin | null> {
	const rows = await db
		.delete(kernelConversationArtifactPins)
		.where(
			and(
				eq(kernelConversationArtifactPins.id, input.pinId),
				eq(kernelConversationArtifactPins.organizationId, input.organizationId),
				eq(kernelConversationArtifactPins.conversationId, input.conversationId),
			),
		)
		.returning();
	return rows[0] ?? null;
}
