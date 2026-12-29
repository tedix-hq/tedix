import { WORKSPACE_VIEWER_HEADER } from "@tedix/auth/workspace-viewer-token";
import { parseEvidencePayload } from "./brain-feedback";
import { verifiedWorkspaceViewer } from "./workspace-work-viewer";
import type { Tedi } from "@tedix/db/schema/tedis";
import { isTrustedRuntimeBridgeCaller } from "../rpc/routers/cognitive-runtime/events-policy";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	type DecisionReader,
	closedChatSessions,
	EVERYONE_READER,
} from "@tedix/db/queries/rationale-records/readable-by";
import { getRationaleRecordById } from "@tedix/db/queries/rationale-records/reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { BaseContext } from "../rpc/orpc";
import { resolveOsWorkspaceContentViewer } from "./os-workspace-visibility";

/**
 * Who a decision is read for. A signed-in person reads what they can open. A
 * personal tedi reads for its owner. Any other caller, such as an
 * organization tedi or an agent, may repeat what it reads to anybody.
 */
export async function resolveDecisionReader(
	context: BaseContext,
	runtimeTediId?: string,
): Promise<DecisionReader> {
	if (context.authType === "user") {
		return context.user?.sub
			? resolveOsWorkspaceContentViewer(context)
			: EVERYONE_READER;
	}
	const tediId =
		context.tediId ??
		(isPlatformPrincipal(context) ? runtimeTediId : undefined);
	if (!tediId || !context.organizationId) return EVERYONE_READER;
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		context.organizationId,
	);
	return tedi?.scope === "personal" && tedi.ownerUserId
		? { userIds: [tedi.ownerUserId] }
		: EVERYONE_READER;
}

/** A record the caller may change: its own tedi's, or one it can read. */
export async function getDecisionForWrite(context: BaseContext, id: string) {
	const record = await getRationaleRecordById(context.db, id, null);
	if (!record) return undefined;
	const own = context.tediId
		? context.tediId === record.tediId
		: context.authType !== "user" && isPlatformPrincipal(context);
	return own
		? record
		: getRationaleRecordById(
				context.db,
				id,
				await resolveDecisionReader(context),
			);
}

/** The tedi's runtime rebuilds its own chats and sees them whole. */
export function readsAsTediRuntime(
	context: BaseContext,
	tediId: string,
): boolean {
	return (
		(context.authType === "tedi" && context.tediId === tediId) ||
		isTrustedRuntimeBridgeCaller(context, tediId)
	);
}

/**
 * Of a tedi's saved conversations, the ones this caller may not open: another
 * person's private chat, read through the tedi that answered in it.
 */
export async function closedTediChats(
	context: BaseContext,
	tedi: Pick<Tedi, "id" | "scope" | "ownerUserId">,
	conversationIds: readonly (string | null | undefined)[],
): Promise<Set<string>> {
	if (readsAsTediRuntime(context, tedi.id)) return new Set();
	const reader = await resolveDecisionReader(context, tedi.id);
	if (
		tedi.scope === "personal" &&
		tedi.ownerUserId &&
		reader.userIds.includes(tedi.ownerUserId)
	)
		return new Set();
	return closedChatSessions(context.db, conversationIds, reader);
}

/**
 * Where a decision came from that a tedi wrote with a tool. The model's own
 * word is not proof, so a chat is named by the runtime's signed token. A tool
 * call without a chat, a task or a stated origin is kept from other readers.
 */
export async function toolDecisionOrigin(
	context: BaseContext,
	input: { orgId: string; workItemId?: string; evidence?: unknown },
): Promise<{ sourceSessionId: string } | undefined> {
	if (!context.tediId || !context.headers?.get("X-Tedix-Mcp-Tool-Id")) return;
	const token = context.headers.get(WORKSPACE_VIEWER_HEADER);
	if (token) {
		const verified = await verifiedWorkspaceViewer(context, input.orgId, token);
		return {
			sourceSessionId: verified
				? `workspace:${verified.viewer.workspaceId}`
				: "unstated",
		};
	}
	if (input.workItemId || parseEvidencePayload(input.evidence).sourceSessionId)
		return;
	return { sourceSessionId: "unstated" };
}
