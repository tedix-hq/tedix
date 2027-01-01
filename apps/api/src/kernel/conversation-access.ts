import type { DbClient } from "@tedix/db/client";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import { listKernelConversationGrants } from "@tedix/db/queries/kernel-conversation-access";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import type { KernelConversationGrantAccess } from "@tedix/db/schema";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { createError, ErrorCodes } from "../rpc/orpc";
import { chatWorkspaceId } from "../rpc/routers/kernel/conversation-ids";

export type KernelConversationAccessLevel = KernelConversationGrantAccess;

export type KernelConversationAccessPolicy = "grant" | "org-wide";

export interface KernelConversationAccessDecision {
	allowed: boolean;
	access: KernelConversationGrantAccess | null;
	policy: KernelConversationAccessPolicy;
}

const ACCESS_RANK: Record<KernelConversationGrantAccess, number> = {
	read: 1,
	edit: 2,
	owner: 3,
};

function accessAllows(
	actual: KernelConversationGrantAccess,
	required: KernelConversationAccessLevel,
): boolean {
	return ACCESS_RANK[actual] >= ACCESS_RANK[required];
}

export async function resolveKernelConversationAccess(
	db: DbClient,
	input: {
		conversationId: string;
		descopeUserId: string | null | undefined;
		organizationId: string;
		required: KernelConversationAccessLevel;
	},
): Promise<KernelConversationAccessDecision> {
	const userId = input.descopeUserId?.trim();
	// A chat in a workspace is open to the people who may chat there.
	const workspaceId = chatWorkspaceId(input.conversationId);
	if (workspaceId) {
		const role = userId
			? await readWorkspaceSessionRole(db, workspaceId, userId)
			: null;
		const allowed = role !== null && operationAllowed(role, "app.chat");
		return { allowed, access: allowed ? "edit" : null, policy: "grant" };
	}
	const pageSize = 50;
	let grantRows: Awaited<ReturnType<typeof listKernelConversationGrants>>;
	try {
		grantRows = await listKernelConversationGrants(db, {
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			limit: pageSize,
		});
		// A full display page can omit the caller's grant. Resolve that
		// participant by the unique conversation/user key before denying.
		if (
			grantRows.length === pageSize &&
			userId &&
			!grantRows.some((grant) => grant.granteeDescopeUserId === userId)
		) {
			const [grant] = await listKernelConversationGrants(db, {
				organizationId: input.organizationId,
				conversationId: input.conversationId,
				granteeDescopeUserId: userId,
				limit: 1,
			});
			if (grant) grantRows.push(grant);
		}
	} catch (error) {
		// Fail CLOSED on any DB error. A missing migration, a mispointed D1
		// binding, or a transient read failure must never widen access — the
		// conversation ACL denies rather than defaulting to allow-all. Do not
		// re-add a "no such table" (or any error-message) allow-all shortcut:
		// that turned an infrastructure fault into a silent authorization bypass.
		console.error({
			component: "api.kernel.conversation-access",
			event: "conversation_access_lookup_failed",
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Conversation access is temporarily unavailable. Try again.",
		);
	}

	if (grantRows.length === 0) {
		return { allowed: true, access: null, policy: "org-wide" };
	}

	if (!userId) return { allowed: false, access: null, policy: "grant" };

	const grant = grantRows
		.filter((row) => row.granteeDescopeUserId === userId)
		.sort((a, b) => ACCESS_RANK[b.access] - ACCESS_RANK[a.access])[0];
	if (!grant) return { allowed: false, access: null, policy: "grant" };

	return {
		allowed: accessAllows(grant.access, input.required),
		access: grant.access,
		policy: "grant",
	};
}
