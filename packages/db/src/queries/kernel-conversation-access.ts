import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	type KernelConversationGrant,
	kernelConversationGrants,
} from "../schema/kernel-conversations";

export async function listKernelConversationGrants(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		granteeDescopeUserId?: string;
		limit?: number;
	},
): Promise<KernelConversationGrant[]> {
	const table = coreTable(db, kernelConversationGrants);
	return db
		.select()
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.conversationId, input.conversationId),
				input.granteeDescopeUserId === undefined
					? undefined
					: eq(table.granteeDescopeUserId, input.granteeDescopeUserId),
			),
		)
		.limit(input.limit ?? 50);
}

export async function hasKernelConversationGrants(
	db: DbQueryClient,
	input: { organizationId: string; conversationId: string },
): Promise<boolean> {
	const table = coreTable(db, kernelConversationGrants);
	const [grant] = await db
		.select({ id: table.id })
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.conversationId, input.conversationId),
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
	const table = coreTable(db, kernelConversationGrants);
	const rows = await db
		.select()
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				anyIds(db, table.conversationId, input.conversationIds),
			),
		);
	for (const row of rows) {
		const list = grouped.get(row.conversationId) ?? [];
		list.push(row);
		grouped.set(row.conversationId, list);
	}
	return grouped;
}
