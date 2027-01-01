import { ORPCError } from "@orpc/server";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { outputFolderName } from "@tedix/api-contract/utils/os-output-folder";
import { listConnectionProviderNames } from "@tedix/db/queries/connection-providers";
import { listOsWorkspaceOrganizationMemberRoles } from "@tedix/db/queries/os-collaborators/people";
import {
	listOsPublicFileShareLinks,
	listOsShareLinks,
} from "@tedix/db/queries/os-shares";
import { listSharesReceived } from "@tedix/db/queries/shares-received";
import {
	countActiveOsShareSessions,
	listOsShareLinkInvitees,
} from "@tedix/db/queries/os-share-guests";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsWorkspaceUserProviderIdsInSlots } from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { shareAccessChange } from "../../lib/os-share-access-preview";
import {
	guestAppRefusalForApp,
	isActive,
	linkWorkspaceId,
	publicShareSenderName,
	stoppedByPrivateWorkspace,
} from "../../lib/os-share-guest-access";
import { workspaceShareSummary } from "../../lib/os-share-workspace-summary";
import { listWorkspaceAccessHolders } from "../../services/workspace-collaborator-access";
import { requireLink, requireResource } from "./share-link-guards";
import { shareLinkPath, shareSenderNames } from "../../services/share-senders";
import { requireOrgId } from "../org-scope";
import { resolveCreator } from "./workspace-request-context";
import { reader } from "./workspace-unread-aggregation";
import {
	authorOs,
	mapShareLink,
	queryDb,
	readOs,
	shareLinkTitle,
	shareUrlFor,
} from "./share-link-shared";

async function appRecipientAccounts(
	db: ReturnType<typeof queryDb>,
	scope: { organizationId: string; workspaceId: string; gadgetId: string },
	revisionId: string | null,
): Promise<string[] | undefined> {
	if (!revisionId) return undefined;
	const revision = await getOsGadgetRevision(db, {
		organizationId: scope.organizationId,
		revisionId,
	});
	if (!revision || revision.gadgetId !== scope.gadgetId) return undefined;
	let manifest: ReturnType<typeof OsGadgetManifestSchema.parse>;
	try {
		manifest = OsGadgetManifestSchema.parse(JSON.parse(revision.manifest));
	} catch {
		return undefined;
	}
	const slots = new Set(manifest.resourceGrants?.map((grant) => grant.slot));
	if (!slots.size) return [];
	const providerIds = await listOsWorkspaceUserProviderIdsInSlots(db, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		slots: [...slots],
	});
	const names = await listConnectionProviderNames(db, providerIds);
	return [...new Set(names.values())].sort((a, b) => a.localeCompare(b));
}

/** Most shares one list names; older ones still open by their address. */
const RECEIVED_LIMIT = 200;

export const sharesReceived = readOs.shares.received.handler(
	async ({ input, context }) => {
		const { scope, readerIds } = reader(context);
		const rows = await listSharesReceived(
			queryDb(context),
			{ ...scope, readerIds },
			{
				limit: RECEIVED_LIMIT,
				excludeArchivedWorkspaceFiles: input.excludeArchivedWorkspaceFiles,
			},
		);
		const names = await shareSenderNames(context, scope.organizationId, rows);
		return {
			items: rows.map(
				({ publicId, sharedByKind: _kind, sharedById, ...share }) => ({
					...share,
					path: shareLinkPath(publicId, share.title),
					sharedByName: names.get(sharedById) ?? null,
				}),
			),
		};
	},
);

/** Most public links one list names. */
const PUBLIC_LINKS_LIMIT = 200;

export const sharesPublicLinks = readOs.shares.publicLinks.handler(
	async ({ context }) => {
		const creator = resolveCreator(context);
		const rows = await listOsPublicFileShareLinks(queryDb(context), {
			organizationId: requireOrgId(context),
			createdByKind: creator.kind,
			createdById: creator.id,
			now: new Date().toISOString(),
			limit: PUBLIC_LINKS_LIMIT,
		});
		const urlFor = await shareUrlFor(context);
		const items = await Promise.all(
			rows.map(async ({ link, lastOpenedAt }) => {
				// The same rule as the file's own link list: a file that is gone,
				// or in a private workspace this person no longer runs, is left out.
				const found = await requireResource(
					context,
					"output",
					link.resourceId,
					undefined,
					"list",
				).catch((error: unknown) => {
					if (error instanceof ORPCError && error.code === "NOT_FOUND")
						return null;
					throw error;
				});
				if (
					!found ||
					(found.isPrivate &&
						stoppedByPrivateWorkspace(link, { visibility: "private" }))
				)
					return null;
				return {
					share: mapShareLink(link, urlFor, found.title),
					title: found.title ?? "",
					lastOpenedAt,
				};
			}),
		);
		return { items: items.filter((item) => item !== null) };
	},
);

export const sharesList = readOs.shares.list.handler(
	async ({ input, context }) => {
		const { resource, title, isPrivate } = await requireResource(
			context,
			input.resourceType,
			input.resourceId,
			undefined,
			"list",
		);
		// Private workspaces allow invite previews but never expose link history.
		if (input.resourceType === "workspace" && isPrivate) {
			const { connectedData } = await workspaceShareSummary(queryDb(context), {
				organizationId: resource.organizationId,
				workspaceId: resource.id,
			});
			return { items: [], connectedData };
		}
		const stopped = (row: OsShareLinkRow) =>
			isPrivate && stoppedByPrivateWorkspace(row, { visibility: "private" });
		const db = queryDb(context);
		const rows = await listOsShareLinks(db, {
			organizationId: resource.organizationId,
			resourceType: input.resourceType,
			resourceId: resource.id,
		});
		const urlFor = await shareUrlFor(context);
		const items = rows.map((row) =>
			mapShareLink(
				row,
				urlFor,
				row.folderPath ? outputFolderName(row.folderPath) : title,
				stopped(row),
			),
		);
		if (input.resourceType === "folder") return { items };
		if (input.resourceType === "workspace") {
			return {
				items,
				...(await workspaceShareSummary(db, {
					organizationId: resource.organizationId,
					workspaceId: resource.id,
				})),
			};
		}
		const now = new Date().toISOString();
		const primaryLink = rows.find(
			(row) =>
				(row.resourceType !== "gadget" || row.role !== "viewer") &&
				!row.revokedAt &&
				(row.disabledAt || stopped(row) || isActive(row, now)),
		);
		if (input.resourceType === "output") {
			const creator = primaryLink
				? { kind: primaryLink.createdByKind, id: primaryLink.createdById }
				: resolveCreator(context);
			const publicFileSenderName = await publicShareSenderName(db, {
				organizationId: resource.organizationId,
				createdByKind: creator.kind,
				createdById: creator.id,
			});
			return { items, publicFileSenderName };
		}
		if (!("currentRevisionId" in resource) || !resource.workspaceId)
			return { items };
		const revisionId =
			primaryLink?.pinnedRevisionId ?? resource.currentRevisionId;
		const recipientAccounts = await appRecipientAccounts(
			db,
			{
				organizationId: resource.organizationId,
				workspaceId: resource.workspaceId,
				gadgetId: resource.id,
			},
			revisionId,
		);
		return {
			items,
			recipientAccounts,
			guestRefusal: await guestAppRefusalForApp(
				db,
				{
					...resource,
					currentRevisionId: revisionId,
					workspaceId: resource.workspaceId,
				},
				primaryLink && isActive(primaryLink, now) && !stopped(primaryLink)
					? [primaryLink.id]
					: [],
			),
		};
	},
);

export const sharesPreviewRevoke = readOs.shares.previewRevoke.handler(
	async ({ input, context }) => {
		const db = queryDb(context);
		const { link: row, stopped } = await requireLink(context, input.shareId);
		return {
			share: mapShareLink(
				row,
				await shareUrlFor(context),
				await shareLinkTitle(context, row),
				stopped,
			),
			activeSessionCount: await countActiveOsShareSessions(
				db,
				row.id,
				new Date().toISOString(),
			),
		};
	},
);

/** A page used this recently counts as open now; a closed one drops out. */
const OPEN_PAGE_WINDOW_MS = 60_000;

/**
 * Say what a change would do before it is made: who the link stops reaching
 * and who it starts reaching. Reads only; the change itself goes through its
 * own procedure and its own checks.
 */
export const sharesPreviewChange = authorOs.shares.previewChange.handler(
	async ({ input, context }) => {
		const db = queryDb(context);
		const { link, isPrivate, stopped } = await requireLink(
			context,
			input.shareId,
		);
		const now = new Date().toISOString();
		const { change } = input;
		const before = {
			open: isActive(link, now) && !stopped,
			access: link.access,
		};
		const after =
			change.kind === "off"
				? { open: false, access: link.access }
				: change.kind === "on"
					? {
							open:
								isActive({ ...link, disabledAt: null }, now) &&
								!(isPrivate && link.resourceType === "workspace"),
							access: link.access,
						}
					: change.kind === "access"
						? { open: before.open, access: change.access }
						: before;
		const invitees = await listOsShareLinkInvitees(db, {
			organizationId: link.organizationId,
			shareLinkId: link.id,
		});
		const userIds = invitees.flatMap((row) => (row.userId ? [row.userId] : []));
		const members = new Set(
			(
				await listOsWorkspaceOrganizationMemberRoles(db, {
					organizationId: link.organizationId,
					userIds,
				})
			).map((member) => member.userId),
		);
		const workspaceId = await linkWorkspaceId(db, link);
		const workspace = workspaceId
			? await getOsWorkspace(db, {
					organizationId: link.organizationId,
					workspaceId,
				})
			: null;
		const holders =
			workspace?.status === "active"
				? await listWorkspaceAccessHolders(db, workspace, userIds)
				: new Set<string>();
		const result = shareAccessChange({
			before,
			after,
			invitees: invitees.map((row) => ({
				id: row.id,
				inOrganization: row.userId !== null && members.has(row.userId),
				inWorkspace: row.userId !== null && holders.has(row.userId),
			})),
			removedInviteeId:
				change.kind === "removeInvitee" ? change.inviteeId : undefined,
		});
		// Turning a link off, or tightening who it reaches, ends every open
		// session; removing one person ends theirs on their next read.
		const endsSessions =
			before.open &&
			(change.kind === "off" ||
				(change.kind === "access" &&
					change.access !== link.access &&
					change.access !== "anyone_with_link"));
		return {
			...result,
			openNow: endsSessions
				? await countActiveOsShareSessions(
						db,
						link.id,
						now,
						// An open page checks its session every few seconds.
						new Date(Date.parse(now) - OPEN_PAGE_WINDOW_MS).toISOString(),
					)
				: 0,
		};
	},
);
