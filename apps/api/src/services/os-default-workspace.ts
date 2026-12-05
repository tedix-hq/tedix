/**
 * Where outputs made in a chat with no workspace go.
 *
 * A chat started from /chat is a plain Home conversation. When it is asked for
 * a document, sheet or deck, the output goes to the member's own private
 * workspace (created once, named after them, when they have none), never to
 * a new workspace per chat. A turn with no single member behind it uses the
 * organization's "General" workspace, also created once and reused.
 */
import { createInitializedWorkspace } from "./workspace-document-owner";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { DbQueryClient } from "@tedix/db/query-client";
import { getMemberNameByUserId } from "@tedix/db/queries/organization-members";
import {
	createOsWorkspace,
	getOsWorkspaceByName,
	getPersonalOsWorkspace,
	listPersonalOsWorkspaces,
} from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";

export const DEFAULT_OS_WORKSPACE_NAME = "General";
/** The name of a member's own space when their name is unknown. */
const PERSONAL_OS_WORKSPACE_NAME = "Chats";

const DEFAULT_OS_WORKSPACE_DESCRIPTION =
	"Documents, sheets and decks made in chats that have no workspace of their own.";

/** A name unique to this member, for when another workspace took the plain one. */
function personalNameFallback(base: string, ownerUserId: string): string {
	let hash = 0;
	for (const char of ownerUserId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return `${base} · ${hash.toString(16).padStart(8, "0")}`;
}

function chatsWorkspaceNames(ownerUserId: string) {
	return [
		PERSONAL_OS_WORKSPACE_NAME,
		personalNameFallback(PERSONAL_OS_WORKSPACE_NAME, ownerUserId),
	] as const;
}

export async function getChatsOsWorkspace(
	db: DbQueryClient,
	input: { organizationId: string; ownerUserId: string },
) {
	const names = chatsWorkspaceNames(input.ownerUserId);
	const workspaces = await listPersonalOsWorkspaces(db, { ...input, names });
	return workspaces.find(({ name }) => name === names[0]) ?? workspaces[0];
}

async function createOrReuseByName(
	db: DbQueryClient,
	row: Omit<Parameters<typeof createOsWorkspace>[1], "id" | "name">,
	names: readonly string[],
	isUsable: (existing: OsWorkspaceRow) => boolean | Promise<boolean>,
): Promise<OsWorkspaceRow | null> {
	for (const name of names) {
		const lookup = { organizationId: row.organizationId, name };
		const existing = await getOsWorkspaceByName(db, lookup);
		if (existing) {
			if (await isUsable(existing)) return existing;
			continue;
		}
		try {
			return await createOsWorkspace(db, {
				...row,
				id: crypto.randomUUID(),
				name,
			});
		} catch (error) {
			// A concurrent first use created it; names are unique per organization.
			const raced = await getOsWorkspaceByName(db, lookup);
			if (!raced) throw error;
			if (await isUsable(raced)) return raced;
		}
	}
	return null;
}

/**
 * The default workspace for a chat output. Null when it cannot be used (for
 * example an operator archived General): the output then stays unassigned.
 */
export async function ensureDefaultOsWorkspace(
	db: DbQueryClient,
	input: {
		organizationId: string;
		/** The member the turn acts for; null when no single member is behind it. */
		ownerUserId: string | null;
		createdByKind: OsWorkspaceRow["createdByKind"];
		createdById: string;
		defaultChats?: boolean;
	},
): Promise<OsWorkspaceRow | null> {
	return createInitializedWorkspace(async () => {
		const now = new Date().toISOString();
		const base = {
			organizationId: input.organizationId,
			description: DEFAULT_OS_WORKSPACE_DESCRIPTION,
			status: "active" as const,
			createdByKind: input.createdByKind,
			createdById: input.createdById,
			createdAt: now,
			updatedAt: now,
		};
		const ownerUserId = input.ownerUserId;
		if (ownerUserId) {
			if (input.defaultChats) {
				const scope = { organizationId: input.organizationId, ownerUserId };
				const existing = await getChatsOsWorkspace(db, scope);
				if (existing) return existing;
				return createOrReuseByName(
					db,
					{ ...base, visibility: "private", ownerUserId },
					chatsWorkspaceNames(ownerUserId),
					async ({ id }) => (await getChatsOsWorkspace(db, scope))?.id === id,
				);
			}
			const personal = await getPersonalOsWorkspace(db, {
				organizationId: input.organizationId,
				ownerUserId,
			});
			if (personal) return personal;
			// Named after the member, like "Robin". A workspace of that name is
			// reused only when it is this member's personal space too (a
			// concurrent first use made it); any other is not, so the next
			// name is tried.
			const memberName = await getMemberNameByUserId(
				db,
				input.organizationId,
				ownerUserId,
			);
			const name = memberName?.split(/\s+/)[0] || PERSONAL_OS_WORKSPACE_NAME;
			return createOrReuseByName(
				db,
				{ ...base, visibility: "private", ownerUserId },
				[
					name,
					personalNameFallback(name, ownerUserId),
					`${name} · ${crypto.randomUUID().slice(0, 8)}`,
				],
				async (existing) =>
					(
						await getPersonalOsWorkspace(db, {
							organizationId: input.organizationId,
							ownerUserId,
						})
					)?.id === existing.id,
			);
		}
		return createOrReuseByName(
			db,
			base,
			[DEFAULT_OS_WORKSPACE_NAME],
			(existing) =>
				existing.status === "active" && existing.visibility === "org",
		);
	});
}

const CREATE_OUTPUT_TOOL_RE = /^os(?:\.|__)create_os_output$/;

/**
 * Place a planned output create from a workspace-less chat in the default
 * workspace. Runs before the approval card is written, so the approved
 * arguments are the executed ones. Anything else is returned unchanged.
 */
export async function placeChatOutputInDefaultWorkspace<
	T extends { toolName: string; args: Record<string, unknown> },
>(
	proposal: T,
	resolveDefault: () => Promise<{ id: string } | null>,
): Promise<T> {
	if (!CREATE_OUTPUT_TOOL_RE.test(proposal.toolName)) return proposal;
	const current = proposal.args.workspaceId;
	if (typeof current === "string" && current.trim()) return proposal;
	// Placement is a convenience: when it fails the output is still made,
	// unassigned, rather than the write being lost.
	const workspace = await resolveDefault().catch((error: unknown) => {
		console.warn({
			component: "os.default_workspace",
			event: "default_workspace_unavailable",
			exception: safeExceptionTopology(error),
		});
		return null;
	});
	if (!workspace) return proposal;
	return { ...proposal, args: { ...proposal.args, workspaceId: workspace.id } };
}
