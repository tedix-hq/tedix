import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { eventIterator, oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	OS_SHARE_PUBLIC_ID_PATTERN,
	OsShareFileRoleSchema,
} from "../schemas/os-share-links";
import {
	OsAccessRequestSchema,
	OsAffectedCollaboratorSchema,
	OsCollaboratorLinkSchema,
	OsCollaboratorRoleSchema,
	OsCollaboratorSchema,
	OsCollaboratorTargetSchema,
	OsInviteSuggestionSchema,
	OsSharedWorkspaceSchema,
	OsWorkspaceEventKindSchema,
	OsWorkspaceCapabilitySchema,
	OsWorkspaceLeaveStatusSchema,
} from "../schemas/os-collaborators";

/**
 * Workspace collaborators: people with their own Tedix sign-in who were
 * added by email or joined through a share link. Access comes from a
 * permission graph recomputed on every open; nothing stores a role. Signed-in
 * humans only. RPC-only.
 */

const workspaceId = z.string().uuid().describe("Workspace to share");
const shareKey = z
	.string()
	.regex(/^[A-Za-z0-9_-]{22}$/)
	.describe("Share-link key from the link's #share= fragment");

const OpenedAppSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	description: z.string().nullable(),
	entry: z
		.string()
		.nullable()
		.describe("The deployed view the app renders; null before a revision"),
});

export const osCollaboratorsContract = oc
	.route({ tags: ["os-collaborators"], prefix: "/os-collaborators" })
	.errors(baseErrors)
	.router({
		access: oc
			.route({
				method: "GET",
				path: "/workspaces/{workspaceId}/access",
				summary: "Check your current workspace role",
				description:
					"Also says whether you can leave the workspace and, if not, why.",
				mcp: {
					tool: "get_workspace_access",
					renameFrom: "access_os_collaborators",
					scope: "mcp:apps.read",
				},
			})
			.input(z.object({ workspaceId }).strict())
			.output(
				z.object({
					role: OsCollaboratorRoleSchema,
					leave: OsWorkspaceLeaveStatusSchema,
				}),
			),
		events: oc
			.route({
				method: "GET",
				path: "/workspaces/{workspaceId}/events",
				summary: "Wait for workspace changes",
				description:
					"Long poll for change hints in one workspace: access, proposals, runs and drafts. Without `after` it returns the current cursor at once. With `after` it holds up to `waitMs` and returns as soon as something newer exists. A hint names what changed, never its content; read the canonical API for that. Losing access returns FORBIDDEN, like every workspace read.",
				mcp: {
					hidden: true,
					retired: true,
					tool: "wait_for_workspace_events",
					renameFrom: "events_os_collaborators",
					scope: "mcp:apps.read",
				},
			})
			.input(
				z
					.object({
						workspaceId,
						after: z.coerce
							.number()
							.int()
							.nonnegative()
							.optional()
							.describe("Cursor from the previous response"),
						waitMs: z.coerce.number().int().min(0).max(25_000).optional(),
					})
					.strict(),
			)
			.output(
				z.object({
					cursor: z.number().int().nonnegative(),
					kinds: z.array(OsWorkspaceEventKindSchema),
				}),
			),
		watchEvents: oc
			.route({
				method: "GET",
				path: "/workspaces/{workspaceId}/event-stream",
				summary: "Follow workspace changes on an open screen",
				// A live event stream for open Tedix OS screens; a tool call cannot hold it open. Agents use wait_for_workspace_events.
				mcp: { hidden: true },
			})
			.input(
				z
					.object({
						workspaceId,
						after: z.coerce
							.number()
							.int()
							.nonnegative()
							.optional()
							.describe("Cursor of the last event this screen received"),
					})
					.strict(),
			)
			.output(
				eventIterator(
					z.object({
						cursor: z.number().int().nonnegative(),
						kinds: z.array(OsWorkspaceEventKindSchema),
					}),
				),
			),
		open: oc
			.route({
				method: "POST",
				path: "/workspaces/{workspaceId}/open",
				summary: "Open a workspace as yourself",
				description:
					"Redeems an optional share key and opens the workspace in one call. Your role is recomputed from the permission graph and returned with the operations it allows. A workspace you cannot reach returns FORBIDDEN with no detail about it.",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(
				z
					.object({
						workspaceId,
						appId: z.string().uuid().optional(),
						shareKey: shareKey.optional(),
					})
					.strict(),
			)
			.output(
				z.object({
					workspace: z.object({
						id: z.string().uuid(),
						title: z.string(),
						ownerName: z.string().nullable(),
					}),
					role: OsCollaboratorRoleSchema,
					isOwner: z.boolean(),
					capability: OsWorkspaceCapabilitySchema,
					mayAskForMore: z
						.boolean()
						.describe("The workspace has one owner who can give more access"),
					apps: z.array(OpenedAppSchema),
				}),
			),
		presence: oc
			.route({
				method: "GET",
				path: "/workspaces/{workspaceId}/presence",
				summary: "Authorize workspace presence",
				description:
					"Returns only the signed-in person's allowlisted roster identity and effective workspace role.",
				mcp: {
					tool: "authorize_workspace_presence",
					renameFrom: "presence_os_collaborators",
					scope: "mcp:apps.read",
				},
			})
			.input(z.object({ workspaceId }).strict())
			.output(
				z.object({
					workspaceId: z.string().uuid(),
					/** The signed-in person's id, so a workspace object can name them on its ledger. */
					userId: z.string(),
					displayName: z.string(),
					/** `inspect`: an organization admin's recorded, read-only inspection. */
					role: z.enum(["owner", "build", "use", "inspect"]),
				}),
			),
		list: oc
			.route({
				method: "GET",
				path: "/workspaces/{workspaceId}/collaborators",
				summary: "List who has access and the active share links",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(z.object({ workspaceId }).strict())
			.output(
				z.object({
					role: OsCollaboratorRoleSchema,
					isOwner: z.boolean(),
					ownerName: z
						.string()
						.nullable()
						.describe("The owner, or the organization for a shared workspace"),
					collaborators: z.array(OsCollaboratorSchema),
					links: z.array(OsCollaboratorLinkSchema),
				}),
			),
		suggestPeople: oc
			.route({
				method: "GET",
				path: "/people",
				summary: "Find people and tedis in your organization to invite",
				description:
					"Matches active people by name or email and tedis by name in your own organization. Never returns anyone from another organization.",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(
				z
					.object({
						query: z.string().trim().min(1).max(100),
						limit: z.coerce.number().int().min(1).max(20).default(8),
					})
					.strict(),
			)
			.output(z.object({ people: z.array(OsInviteSuggestionSchema) })),
		add: oc
			.route({
				method: "POST",
				path: "/workspaces/{workspaceId}/collaborators",
				summary: "Add a person or tedi",
				description:
					"Grants a person by email or a tedi by its own id access at a role no higher than your own. A tedi must belong to the workspace's organization.",
				mcp: { writeRisk: "high", scope: "mcp:apps.write" },
			})
			.input(
				z
					.object({
						workspaceId,
						email: z.string().trim().email().max(320).optional(),
						tediId: z.string().uuid().optional(),
						role: OsCollaboratorRoleSchema,
					})
					.strict()
					.refine(
						(input) => Boolean(input.email) !== Boolean(input.tediId),
						"Choose one person or tedi",
					),
			)
			.output(z.object({ collaborator: OsCollaboratorSchema })),
		createLink: oc
			.route({
				method: "POST",
				path: "/workspaces/{workspaceId}/links",
				summary: "Create a share link",
				description:
					"Returns the link and a key for it. The key is shown once; only its hash is stored. Without a label this is your default link for the workspace at that role: calling again returns the same link with a new key. With a label it makes a separate link each time.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(
				z
					.object({
						workspaceId,
						role: OsCollaboratorRoleSchema,
						label: z
							.string()
							.trim()
							.max(120)
							.optional()
							.describe("Leave out for your default link"),
					})
					.strict(),
			)
			.output(z.object({ link: OsCollaboratorLinkSchema, key: z.string() })),
		setRole: oc
			.route({
				method: "POST",
				path: "/workspaces/{workspaceId}/collaborators/{userId}/role",
				summary: "Change a person's role",
				description:
					"Workspace owners and organization administrators can replace every grant to a person. Other builders can change only their own direct grant. Returns anyone whose access fell, including people the recipient had shared with.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(
				z
					.object({
						workspaceId,
						userId: z.string().min(1).max(200),
						role: OsCollaboratorRoleSchema,
					})
					.strict(),
			)
			.output(z.object({ affected: z.array(OsAffectedCollaboratorSchema) })),
		updateLink: oc
			.route({
				method: "PATCH",
				path: "/workspaces/{workspaceId}/links/{linkId}",
				summary: "Change a share link's label or role",
				description:
					"Edits an active link in place; no key is minted or shown. Only the workspace owner or an organization owner or admin may do this. People who joined through the link follow its new role.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(
				z
					.object({
						workspaceId,
						linkId: z.string().uuid(),
						role: OsCollaboratorRoleSchema.optional(),
						label: z.string().trim().max(120).nullable().optional(),
					})
					.strict(),
			)
			.output(
				z.object({
					link: OsCollaboratorLinkSchema,
					affected: z.array(OsAffectedCollaboratorSchema),
				}),
			),
		copyLink: oc
			.route({
				method: "POST",
				path: "/workspaces/{workspaceId}/links/{linkId}/keys",
				summary: "Mint another key for a share link",
				description:
					"Old keys cannot be shown again, so copying a link mints a new key for it.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(z.object({ workspaceId, linkId: z.string().uuid() }).strict())
			.output(z.object({ key: z.string() })),
		previewRemove: oc
			.route({
				method: "GET",
				path: "/workspaces/{workspaceId}/removal-impact",
				summary: "Preview who loses or narrows access",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(
				z.object({ workspaceId, target: OsCollaboratorTargetSchema }).strict(),
			)
			.output(z.object({ affected: z.array(OsAffectedCollaboratorSchema) })),
		remove: oc
			.route({
				method: "POST",
				path: "/workspaces/{workspaceId}/removals",
				summary: "Remove a person or revoke a share link",
				description:
					"The owner removes every grant to a person; anyone else removes only their own, or themselves. Revoking a link flags it. keepUserIds re-adds listed dependents from you at their previous role.",
				mcp: { scope: "mcp:apps.write", writeRisk: "high" },
			})
			.input(
				z
					.object({
						workspaceId,
						target: OsCollaboratorTargetSchema,
						keepUserIds: z
							.array(z.string().min(1).max(200))
							.max(50)
							.default([]),
					})
					.strict(),
			)
			.output(z.object({ affected: z.array(OsAffectedCollaboratorSchema) })),
		leave: oc
			.route({
				method: "POST",
				path: "/workspaces/{workspaceId}/leave",
				summary: "Leave a workspace shared with you",
				description:
					"Removes your own access and takes the workspace off your shared list. People you added lose the access you gave them. The owner cannot leave, and neither can someone whose access comes from the whole organization or from a share link that is still on.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(z.object({ workspaceId }).strict())
			.output(z.object({ left: z.literal(true) })),
		listShared: oc
			.route({
				method: "GET",
				path: "/shared-workspaces",
				summary: "Workspaces shared with you that you have opened",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(z.object({}).strict())
			.output(z.object({ items: z.array(OsSharedWorkspaceSchema) })),
		dismissShared: oc
			.route({
				method: "POST",
				path: "/shared-workspaces/{workspaceId}/dismiss",
				summary: "Hide a shared workspace from your list",
				description: "Does not change your access.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(z.object({ workspaceId }).strict())
			.output(z.object({ dismissed: z.literal(true) })),
		askAccess: oc
			.route({
				method: "POST",
				path: "/access-requests",
				summary: "Ask for access, or for more access",
				description:
					"Sends one request to the person who decides: the owner of a private workspace, or the admin who made an invited-only link. Asking again while it is open sends nothing new. Give either workspaceId, with the access wanted, or the publicId in a /s/ link.",
				mcp: { tool: "ask_for_access", scope: "mcp:apps.write" },
			})
			.input(
				z
					.object({
						workspaceId: workspaceId.optional(),
						role: OsCollaboratorRoleSchema.default("use"),
						publicId: z.string().regex(OS_SHARE_PUBLIC_ID_PATTERN).optional(),
						fileRole: OsShareFileRoleSchema.default("view").describe(
							"With publicId of a file: ask to comment on it or edit it",
						),
					})
					.strict()
					.refine(
						(input) => Boolean(input.workspaceId) !== Boolean(input.publicId),
						"Give a workspace or a link",
					),
			)
			.output(
				z.object({
					askedAt: z.string(),
					isNew: z.boolean().describe("False when this was asked before"),
				}),
			),
		accessRequests: oc
			.route({
				method: "GET",
				path: "/access-requests",
				summary: "List the access requests you decide",
				mcp: { tool: "list_access_requests", scope: "mcp:apps.read" },
			})
			.input(z.object({}).strict())
			.output(z.object({ items: z.array(OsAccessRequestSchema) })),
		answerAccess: oc
			.route({
				method: "POST",
				path: "/access-requests/{requestId}/answer",
				summary: "Give or decline access someone asked for",
				description:
					"Only the person the request went to can answer. Giving access does the same as adding the person in Share. The person who asked is told either way.",
				mcp: { tool: "answer_access_request", scope: "mcp:apps.write" },
			})
			.input(
				z.object({ requestId: z.string().uuid(), give: z.boolean() }).strict(),
			)
			.output(z.object({ status: z.enum(["given", "declined"]) })),
	});
