import { WORKSPACE_VIEWER_HEADER } from "@tedix/auth/workspace-viewer-token";
import { parseEvidencePayload } from "./brain-feedback";
import { verifiedWorkspaceViewer } from "./workspace-work-viewer";
import type { Tedi } from "@tedix/db/schema/tedis";
import { isTrustedRuntimeBridgeCaller } from "../rpc/routers/cognitive-runtime/events-policy";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	type DecisionReader,
	anotherPersonsChatSessions,
	closedChatSessions,
	closedHomeRuns,
	EVERYONE_READER,
} from "@tedix/db/queries/rationale-records/readable-by";
import type { FactReader } from "@tedix/db/queries/memory-graph/readable-by";
import { getRationaleRecordById } from "@tedix/db/queries/rationale-records/reads";
import { getAuditEventsByResource } from "@tedix/db/queries/audit/search";
import { listPrivateWorkspaceIdsSharedWith } from "@tedix/db/queries/os-workspace-access/batch-reads";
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
	return tedi && isPersonal(tedi)
		? personalOwnerReader(context, tedi)
		: EVERYONE_READER;
}

/** Who stored facts are read for: the same people, and a tedi as itself. */
export async function resolveFactReader(
	context: BaseContext,
): Promise<FactReader> {
	return {
		...(await resolveDecisionReader(context)),
		tediId: context.tediId,
	};
}

type TediAccess = Pick<Tedi, "id" | "organizationId" | "scope" | "ownerUserId">;

const isPersonal = <T extends TediAccess>(
	tedi: T,
): tedi is T & { ownerUserId: string } =>
	tedi.scope === "personal" && Boolean(tedi.ownerUserId);

/** A personal tedi reads what its owner can open, also what they were given. */
async function personalOwnerReader(
	context: BaseContext,
	tedi: TediAccess & { ownerUserId: string },
): Promise<DecisionReader> {
	return {
		userIds: [tedi.ownerUserId],
		workspaceIds: await listPrivateWorkspaceIdsSharedWith(
			context.db,
			tedi.organizationId,
			tedi.ownerUserId,
		),
	};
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

/**
 * The tedi's runtime rebuilds its own chats and sees them whole. A tool the
 * tedi calls does not: it answers whoever is asking.
 */
export function readsAsTediRuntime(
	context: BaseContext,
	tediId: string,
): boolean {
	return isTrustedRuntimeBridgeCaller(context, tediId);
}

/** The chat in a runtime conversation id, whichever way the tedi is named. */
const chatOf = (conversationId: string) =>
	/(?:^|:)(workspace:[^:]+|agent:main:chat-.+)/.exec(conversationId)?.[1];

/**
 * Of a tedi's saved conversations, the ones this caller may not open: another
 * person's private chat, read through the tedi that answered in it.
 */
export async function closedTediChats(
	context: BaseContext,
	tedi: TediAccess,
	conversationIds: readonly (string | null | undefined)[],
	/** The conversation the tedi's own runtime answers in, when a tool reads. */
	forConversationId?: string,
): Promise<Set<string>> {
	const runtime = readsAsTediRuntime(context, tedi.id);
	if (runtime && forConversationId === undefined) return new Set();
	if (runtime && isPersonal(tedi))
		return anotherPersonsChatSessions(
			context.db,
			conversationIds,
			await personalOwnerReader(context, tedi),
		);
	if (runtime) {
		const closed = await closedChatSessions(
			context.db,
			conversationIds,
			EVERYONE_READER,
		);
		const chat = chatOf(forConversationId!);
		for (const id of closed) if (chat && chatOf(id) === chat) closed.delete(id);
		return closed;
	}
	const reader = await resolveDecisionReader(context, tedi.id);
	return ownsTedi(tedi, reader)
		? anotherPersonsChatSessions(context.db, conversationIds, reader)
		: closedChatSessions(context.db, conversationIds, reader);
}

const ownsTedi = (tedi: TediAccess, reader: DecisionReader) =>
	isPersonal(tedi) && reader.userIds.includes(tedi.ownerUserId);

type ConversationRow = {
	conversationId?: string | null;
	runId?: string | null;
};

/**
 * Of these rows, the runs a Home chat the caller cannot open handed to the
 * tedi's general conversation, whose name does not say where a run came from.
 */
export async function closedGeneralRuns(
	context: BaseContext,
	tedi: TediAccess,
	rows: readonly ConversationRow[],
	forConversationId?: string,
): Promise<Set<string>> {
	const runtime = readsAsTediRuntime(context, tedi.id);
	const runIds = rows.flatMap((row) =>
		row.runId && isGeneralConversation(row.conversationId) ? row.runId : [],
	);
	if (!runIds.length || (runtime && forConversationId === undefined))
		return new Set();
	const reader =
		runtime && isPersonal(tedi)
			? await personalOwnerReader(context, tedi)
			: runtime
				? EVERYONE_READER
				: await resolveDecisionReader(context, tedi.id);
	return closedHomeRuns(
		context.db,
		tedi.organizationId,
		runIds,
		reader,
		ownsTedi(tedi, reader),
	);
}

export const isGeneralConversation = (conversationId?: string | null) =>
	/(?:^|:)agent:main:main$/.test(conversationId ?? "");

/**
 * Whether everything the tedi wrote down is its owner's: it is personal and
 * was never anything else. Its audit history says when that was changed.
 */
export async function wasAlwaysPersonal(
	context: BaseContext,
	tedi: TediAccess,
): Promise<boolean> {
	if (!isPersonal(tedi)) return false;
	const changes = await getAuditEventsByResource(
		context.db,
		tedi.organizationId,
		"tedi",
		tedi.id,
		1000,
		["tedi.config_change"],
	);
	return (
		changes.length < 1000 &&
		!changes.some(
			(change) =>
				Array.isArray(change.metadata?.fields) &&
				change.metadata.fields.includes("scope"),
		)
	);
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
