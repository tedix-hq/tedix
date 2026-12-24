import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { pgTextArray } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { kernelConversationGrants as grants } from "../schema-pg/core";

type KernelConversationGrant = typeof grants.$inferSelect;

export async function listKernelConversationGrants(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		granteeDescopeUserId?: string;
		limit?: number;
	},
): Promise<KernelConversationGrant[]> {
	return db
		.select()
		.from(grants)
		.where(
			and(
				eq(grants.organizationId, input.organizationId),
				eq(grants.conversationId, input.conversationId),
				input.granteeDescopeUserId === undefined
					? undefined
					: eq(grants.granteeDescopeUserId, input.granteeDescopeUserId),
			),
		)
		.limit(input.limit ?? 50);
}

export async function hasKernelConversationGrants(
	db: DbQueryClient,
	input: { organizationId: string; conversationId: string },
): Promise<boolean> {
	const [grant] = await db
		.select({ id: grants.id })
		.from(grants)
		.where(
			and(
				eq(grants.organizationId, input.organizationId),
				eq(grants.conversationId, input.conversationId),
			),
		)
		.limit(1);
	return grant !== undefined;
}

/** Every grant row of each conversation in `conversationIds`, grouped by conversation. */
export async function listKernelConversationGrantsByConversation(
	db: DbClient,
	input: { organizationId: string; conversationIds: string[] },
): Promise<Map<string, KernelConversationGrant[]>> {
	const grouped = new Map<string, KernelConversationGrant[]>();
	if (input.conversationIds.length === 0) return grouped;
	const rows = await db
		.select()
		.from(grants)
		.where(
			and(
				eq(grants.organizationId, input.organizationId),
				sql`${grants.conversationId} = ANY(${pgTextArray(input.conversationIds)}::text[])`,
			),
		);
	for (const row of rows) {
		const list = grouped.get(row.conversationId) ?? [];
		list.push(row);
		grouped.set(row.conversationId, list);
	}
	return grouped;
}
