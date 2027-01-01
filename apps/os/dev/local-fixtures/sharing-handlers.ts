/** Local fixture handlers: Share link and collaborator procedures. */

import type {
	OsShareInvitee,
	OsShareLink,
} from "@tedix/api-contract/schemas/os-share-links";
import type {
	OsClientShareFileSchema,
	OsClientSharePlanSchema,
} from "@tedix/api-contract/schemas/os-share-links";
import type { z } from "zod";
import { osShareTitleSlug } from "@tedix/api-contract/utils/share-slug";
import { now, ORG_ID, RpcError } from "./core";
import { findOutput, findWorkspace } from "./lookups";
import {
	findLocalShareLink,
	isLocalShareActive,
	localCollaboratorLinks,
	localCollaborators,
	localRemovalImpact,
	localShareInvitees,
	localShareKey,
	localShareLinks,
	localShareOpenedAt,
	localSharePasswords,
	localSharePeople,
	localShareTitle,
} from "./sharing";
import { state } from "./state";

type OsClientShareFile = z.infer<typeof OsClientShareFileSchema>;
type OsClientSharePlan = z.infer<typeof OsClientSharePlanSchema>;

/** Client shares made in this sample session. */
const localClientShares = new Map<
	string,
	{ share: OsShareLink; plan: OsClientSharePlan; responses: [] }
>();

function clientShareFiles(workspaceId: string): OsClientShareFile[] {
	return state.outputs.flatMap((output) => {
		const revision = state.outputRevisions.findLast(
			(row) => row.outputId === output.id,
		);
		return output.workspaceId === workspaceId && revision
			? [
					{
						id: output.id,
						revisionId: revision.id,
						title: output.title,
						kind: output.kind,
					},
				]
			: [];
	});
}

export const sharingHandlers = {
	"osShares/shares/client/list": (input: { workspaceId: string }) => ({
		files: clientShareFiles(findWorkspace(input.workspaceId).id),
		shares: [...localClientShares.values()].filter(
			({ share }) => share.resourceId === input.workspaceId,
		),
	}),
	"osShares/shares/client/preview": (input: {
		workspaceId: string;
		title: string;
		recipientEmail: string;
		outputIds: string[];
	}) => ({
		id: crypto.randomUUID(),
		proof: "sample".padEnd(43, "x"),
		plan: {
			title: input.title,
			recipientEmail: input.recipientEmail,
			files: clientShareFiles(input.workspaceId).filter((file) =>
				input.outputIds.includes(file.id),
			),
		},
	}),
	"osShares/shares/client/previewFile": (input: { outputId: string }) => ({
		content: state.outputRevisions.findLast(
			(row) => row.outputId === input.outputId,
		)?.content,
	}),
	"osShares/shares/client/create": (
		input: { workspaceId: string; review: { plan: OsClientSharePlan } },
		origin: string,
	) => {
		const publicId = crypto.randomUUID().replaceAll("-", "").slice(0, 22);
		const share: OsShareLink = {
			id: crypto.randomUUID(),
			publicId,
			url: `${origin}/s/${publicId}`,
			organizationId: ORG_ID,
			resourceType: "selection",
			resourceId: input.workspaceId,
			access: "invited",
			role: "viewer",
			revisionMode: "pinned",
			pinnedRevisionId: null,
			note: null,
			policyMaxRole: null,
			policyReason: null,
			policyRestrictedAt: null,
			createdByKind: "user",
			createdById: "local-you",
			createdAt: now(),
			expiresAt: null,
			revokedAt: null,
			disabledAt: null,
		};
		localClientShares.set(share.id, {
			share,
			plan: input.review.plan,
			responses: [],
		});
		return { share };
	},
	"osCollaborators/access": (input: { workspaceId: string }) => {
		findWorkspace(input.workspaceId);
		return { role: "build", leave: "owner" } as const;
	},
	"osCollaborators/presence": (input: { workspaceId: string }) => ({
		workspaceId: findWorkspace(input.workspaceId).id,
		userId: "local-you",
		displayName: "You",
		role: "owner",
	}),
	"osCollaborators/list": (input: { workspaceId: string }) => {
		findWorkspace(input.workspaceId);
		return {
			role: "build",
			isOwner: true,
			ownerName: "You",
			collaborators: localCollaborators.get(input.workspaceId) ?? [],
			links: localCollaboratorLinks.get(input.workspaceId) ?? [],
		};
	},
	// Sample colleagues; their ids match what `add` gives the same address.
	"osCollaborators/suggestPeople": (input: {
		query: string;
		limit?: number;
	}) => {
		const query = input.query.trim().toLowerCase();
		return {
			people: localSharePeople
				.filter((person) =>
					`${person.name} ${person.email}`.toLowerCase().includes(query),
				)
				.slice(0, input.limit ?? 8)
				.map((person) => ({ ...person, principalKind: "user" as const })),
		};
	},
	"osCollaborators/add": (input: {
		workspaceId: string;
		email: string;
		role: "use" | "build";
	}) => {
		findWorkspace(input.workspaceId);
		const collaborator = {
			userId: `local-${input.email.toLowerCase()}`,
			email: input.email.toLowerCase(),
			name: null,
			role: input.role,
			addedBy: ["You"],
			canRemove: true,
			canChangeRole: true,
			lastOpenedAt: null,
		};
		const people = (localCollaborators.get(input.workspaceId) ?? []).filter(
			(person) => person.userId !== collaborator.userId,
		);
		localCollaborators.set(input.workspaceId, [...people, collaborator]);
		return { collaborator };
	},
	"osCollaborators/createLink": (input: {
		workspaceId: string;
		role: "use" | "build";
		label?: string;
	}) => {
		findWorkspace(input.workspaceId);
		const links = localCollaboratorLinks.get(input.workspaceId) ?? [];
		// An unnamed link is the person's own: asking again returns the same one.
		const own = input.label
			? undefined
			: links.find(
					(candidate) =>
						candidate.label === null && candidate.role === input.role,
				);
		if (own) return { link: own, key: localShareKey() };
		const link = {
			id: crypto.randomUUID(),
			role: input.role,
			label: input.label ?? null,
			createdBy: { userId: "local-you", email: null, name: "You" },
			createdAt: now(),
			canRevoke: true,
			canEdit: true,
		};
		localCollaboratorLinks.set(input.workspaceId, [link, ...links]);
		return { link, key: localShareKey() };
	},
	"osCollaborators/setRole": (input: {
		workspaceId: string;
		userId: string;
		role: "use" | "build";
	}) => {
		const person = (localCollaborators.get(input.workspaceId) ?? []).find(
			(candidate) => candidate.userId === input.userId,
		);
		if (!person) throw new RpcError("NOT_FOUND", "That person has no access");
		const oldRole = person.role;
		person.role = input.role;
		person.addedBy = ["You"];
		return {
			affected:
				oldRole === "build" && input.role === "use"
					? [
							{
								userId: person.userId,
								email: person.email,
								name: person.name,
								oldRole,
								newRole: input.role,
							},
						]
					: [],
		};
	},
	"osCollaborators/updateLink": (input: {
		workspaceId: string;
		linkId: string;
		role?: "use" | "build";
		label?: string | null;
	}) => {
		const link = (localCollaboratorLinks.get(input.workspaceId) ?? []).find(
			(candidate) => candidate.id === input.linkId,
		);
		if (!link) throw new RpcError("NOT_FOUND", "Share link not found");
		if (input.role) link.role = input.role;
		if (input.label !== undefined) link.label = input.label?.trim() || null;
		return { link, affected: [] };
	},
	"osCollaborators/copyLink": () => ({ key: localShareKey() }),
	"osCollaborators/previewRemove": (input: {
		workspaceId: string;
		target: { kind: "user"; userId: string } | { kind: "link"; linkId: string };
	}) => ({ affected: localRemovalImpact(input) }),
	"osCollaborators/remove": (input: {
		workspaceId: string;
		target: { kind: "user"; userId: string } | { kind: "link"; linkId: string };
	}) => {
		const affected = localRemovalImpact(input);
		const { target } = input;
		if (target.kind === "user")
			localCollaborators.set(
				input.workspaceId,
				(localCollaborators.get(input.workspaceId) ?? []).filter(
					(person) => person.userId !== target.userId,
				),
			);
		else
			localCollaboratorLinks.set(
				input.workspaceId,
				(localCollaboratorLinks.get(input.workspaceId) ?? []).filter(
					(link) => link.id !== target.linkId,
				),
			);
		return { affected };
	},
	"osCollaborators/open": (input: { workspaceId: string; appId?: string }) => {
		const workspace = findWorkspace(input.workspaceId);
		return {
			workspace: { id: workspace.id, title: workspace.name, ownerName: "You" },
			role: "build" as const,
			isOwner: true,
			capability: {
				workspaceId: workspace.id,
				appId: input.appId ?? null,
				role: "build" as const,
				operations: [],
				actingUserId: "local-you",
				openedAt: now(),
			},
			mayAskForMore: false,
			apps: [],
		};
	},
	// Every local workspace is your own, so the app never offers to leave one;
	// this only answers the call in the server's shape.
	"osCollaborators/leave": (input: { workspaceId: string }) => {
		findWorkspace(input.workspaceId);
		return { left: true };
	},
	"osCollaborators/listShared": () => ({ items: [] }),
	"osCollaborators/dismissShared": () => ({ dismissed: true }),
	"osShares/shares/received": () => ({ items: [] }),
	"osShares/shares/chats/get": () => ({
		enabled: true,
		refusal: null,
		share: null,
		requests: [],
	}),
	"osShares/shares/list": (input: {
		resourceType: OsShareLink["resourceType"];
		resourceId: string;
	}) => ({
		items:
			localShareLinks.get(`${input.resourceType}:${input.resourceId}`) ?? [],
	}),
	"osShares/shares/people/add": (
		input: {
			resourceType: OsShareLink["resourceType"];
			resourceId: string;
			person: string;
			fileRole?: OsShareInvitee["fileRole"];
		},
		origin: string,
	):
		| { status: "which_person"; people: { name: string; email: string }[] }
		| {
				status: "added";
				shareId: string;
				url: string;
				invitee: OsShareInvitee;
		  } => {
		if (input.resourceType !== "output")
			throw new RpcError("BAD_REQUEST", "This sample action shares one file.");
		const output = findOutput(input.resourceId);
		if (output.status !== "active")
			throw new RpcError("NOT_FOUND", "Active file not found.");
		const query = input.person.trim().toLowerCase();
		const matches = localSharePeople.filter(
			({ name, email }) =>
				query && `${name} ${email}`.toLowerCase().includes(query),
		);
		const person =
			matches.find(
				({ name, email }) => name.toLowerCase() === query || email === query,
			) ?? (matches.length === 1 ? matches[0] : undefined);
		if (!person) {
			if (!matches.length)
				throw new RpcError(
					"NOT_FOUND",
					`No sample colleague matches "${input.person}". Try Kai Fictional (kai@example.test).`,
				);
			return {
				status: "which_person",
				people: matches.map(({ name, email }) => ({ name, email })),
			};
		}
		const key = `output:${output.id}`;
		const current = (localShareLinks.get(key) ?? []).find(
			(link) =>
				link.access === "invited" &&
				link.revisionMode === "living" &&
				isLocalShareActive(link),
		);
		const fileRole =
			input.fileRole ??
			(current &&
				localShareInvitees
					.get(current.id)
					?.find((invitee) => invitee.email === person.email)?.fileRole) ??
			"view";
		if (fileRole === "comment")
			throw new RpcError(
				"BAD_REQUEST",
				"Sample file sharing supports Can view and Can edit.",
			);
		if (fileRole === "edit") {
			const content = state.outputRevisions.find(
				({ id }) => id === output.currentRevisionId,
			)?.content;
			if (!output.workspaceId || content?.kind !== "document" || content.file)
				throw new RpcError(
					"BAD_REQUEST",
					"In sample data, editing is available for workspace documents.",
				);
		}
		const share =
			current ??
			sharingHandlers["osShares/shares/create"](
				{ resourceType: "output", resourceId: output.id, access: "invited" },
				origin,
			).share;
		const { invitee } = sharingHandlers["osShares/shares/invitees/add"]({
			shareId: share.id,
			email: person.email,
			fileRole,
		});
		return { status: "added", shareId: share.id, url: share.url, invitee };
	},
	"osShares/shares/create": (
		input: {
			resourceType: OsShareLink["resourceType"];
			resourceId: string;
			folderPath?: string;
			role?: OsShareLink["role"];
			access?: OsShareLink["access"];
			revisionMode?: OsShareLink["revisionMode"];
			pinnedRevisionId?: string;
			note?: string;
			expiresAt?: string;
		},
		origin: string,
	) => {
		const publicId = crypto.randomUUID().replaceAll("-", "").slice(0, 22);
		const slug = input.expiresAt
			? null
			: osShareTitleSlug(localShareTitle(input));
		const share: OsShareLink = {
			id: crypto.randomUUID(),
			publicId,
			url: `${origin}/s/${publicId}${slug ? `/${slug}` : ""}`,
			organizationId: ORG_ID,
			resourceType: input.resourceType,
			resourceId: input.resourceId,
			...(input.folderPath ? { folderPath: input.folderPath } : {}),
			access: input.access ?? "anyone_with_link",
			role: input.role ?? "viewer",
			revisionMode: input.revisionMode ?? "living",
			pinnedRevisionId: input.pinnedRevisionId ?? null,
			note: input.note ?? null,
			policyMaxRole: null,
			policyReason: null,
			policyRestrictedAt: null,
			createdByKind: "user",
			createdById: "local-you",
			createdAt: now(),
			expiresAt: input.expiresAt ?? null,
			revokedAt: null,
			disabledAt: null,
		};
		const key = `${input.resourceType}:${input.resourceId}`;
		localShareLinks.set(key, [share, ...(localShareLinks.get(key) ?? [])]);
		return { share, token: localShareKey() };
	},
	"osShares/shares/createProtected": (
		input: {
			resourceType: OsShareLink["resourceType"];
			resourceId: string;
			password: string;
			expiresAt?: string;
		},
		origin: string,
	): { share: OsShareLink; token: string } => {
		const { password, ...rest } = input;
		const created: { share: OsShareLink; token: string } = sharingHandlers[
			"osShares/shares/create"
		](rest, origin);
		sharingHandlers["osShares/shares/setPassword"]({
			shareId: created.share.id,
			password,
		});
		return created;
	},
	"osShares/shares/setPassword": (input: {
		shareId: string;
		password: string | null;
	}) => {
		const share = findLocalShareLink(input.shareId);
		if (input.password === null) localSharePasswords.delete(share.id);
		else localSharePasswords.set(share.id, input.password);
		share.hasPassword = input.password !== null;
		share.url = share.url.replace(/(\/s\/[^/]+)\/.*$/, "$1");
		return { share, revokedSessionCount: 0 };
	},
	"osShares/shares/publicLinks": () => ({
		items: [...localShareLinks.values()]
			.flat()
			.filter(
				(share) =>
					share.resourceType === "output" &&
					share.access === "anyone_with_link" &&
					isLocalShareActive(share),
			)
			.map((share) => ({
				share,
				title: localShareTitle(share) ?? "",
				lastOpenedAt: localShareOpenedAt.get(share.id) ?? null,
			})),
	}),
	"osShares/shares/invitees/list": (input: { shareId: string }) => ({
		items: localShareInvitees.get(input.shareId) ?? [],
	}),
	"osShares/shares/invitees/add": (input: {
		shareId: string;
		email: string;
		fileRole?: OsShareInvitee["fileRole"];
	}) => {
		findLocalShareLink(input.shareId);
		const email = input.email.trim().toLowerCase();
		const person = localSharePeople.find((person) => person.email === email);
		const existing = (localShareInvitees.get(input.shareId) ?? []).find(
			(invitee) => invitee.email === email,
		);
		if (existing) {
			if (input.fileRole) existing.fileRole = input.fileRole;
			return { invitee: existing };
		}
		const invitee: OsShareInvitee = {
			id: crypto.randomUUID(),
			shareLinkId: input.shareId,
			email,
			userId: person?.userId ?? null,
			name: person?.name ?? null,
			fileRole: input.fileRole ?? "view",
			addedByKind: "user",
			addedById: "local-you",
			addedAt: now(),
		};
		localShareInvitees.set(input.shareId, [
			...(localShareInvitees.get(input.shareId) ?? []),
			invitee,
		]);
		return { invitee };
	},
	"osShares/shares/invitees/remove": (input: {
		shareId: string;
		inviteeId: string;
	}) => {
		const before = localShareInvitees.get(input.shareId) ?? [];
		const after = before.filter((invitee) => invitee.id !== input.inviteeId);
		localShareInvitees.set(input.shareId, after);
		return { removed: after.length !== before.length };
	},
	"osShares/shares/update": (input: {
		shareId: string;
		access?: OsShareLink["access"];
		role?: OsShareLink["role"];
		note?: string | null;
		expiresAt?: string | null;
	}) => {
		const share = findLocalShareLink(input.shareId);
		if (share.revokedAt)
			throw new RpcError(
				"BAD_REQUEST",
				"This link is turned off. Make a new link instead.",
			);
		if (input.access) share.access = input.access;
		if (input.role) share.role = input.role;
		if (input.note !== undefined) share.note = input.note?.trim() || null;
		if (input.expiresAt !== undefined) share.expiresAt = input.expiresAt;
		return { share, revokedSessionCount: 0 };
	},
	"osShares/shares/previewChange": (input: {
		shareId: string;
		change:
			| { kind: "access"; access: OsShareLink["access"] }
			| { kind: "off" | "on" }
			| { kind: "removeInvitee"; inviteeId: string };
	}) => {
		const share = findLocalShareLink(input.shareId);
		const invited = localShareInvitees.get(input.shareId)?.length ?? 0;
		const reach = (open: boolean, access: OsShareLink["access"]) => ({
			people: open && access === "invited" ? invited : 0,
			organization: open && access === "organization",
			anyoneWithLink: open && access === "anyone_with_link",
		});
		const open = !share.revokedAt && !share.disabledAt;
		const was = reach(open, share.access);
		const now =
			input.change.kind === "off"
				? reach(false, share.access)
				: input.change.kind === "on"
					? reach(!share.revokedAt, share.access)
					: input.change.kind === "access"
						? reach(open, input.change.access)
						: {
								...was,
								people: Math.max(0, was.people - 1),
							};
		return {
			loses: {
				people: now.anyoneWithLink ? 0 : Math.max(0, was.people - now.people),
				organization:
					was.organization && !now.organization && !now.anyoneWithLink,
				anyoneWithLink: was.anyoneWithLink && !now.anyoneWithLink,
			},
			gains: {
				people: was.anyoneWithLink ? 0 : Math.max(0, now.people - was.people),
				organization:
					now.organization && !was.organization && !was.anyoneWithLink,
				anyoneWithLink: now.anyoneWithLink && !was.anyoneWithLink,
			},
			remaining: now,
			keepThroughWorkspace: 0,
			openNow: 0,
		};
	},
	"osShares/shares/previewRevoke": (input: { shareId: string }) => ({
		share: findLocalShareLink(input.shareId),
		activeSessionCount: 0,
	}),
	"osShares/shares/revoke": (input: { shareId: string }) => {
		const client = localClientShares.get(input.shareId);
		if (client) {
			client.share.revokedAt = now();
			return { share: client.share, revokedSessionCount: 0 };
		}
		const share = findLocalShareLink(input.shareId);
		share.revokedAt ??= now();
		return { share, revokedSessionCount: 0 };
	},
	"osShares/shares/setDisabled": (input: {
		shareId: string;
		disabled: boolean;
	}) => {
		const share = findLocalShareLink(input.shareId);
		if (share.revokedAt)
			throw new RpcError(
				"BAD_REQUEST",
				"This link was deleted. Make a new link instead.",
			);
		share.disabledAt = input.disabled ? (share.disabledAt ?? now()) : null;
		return { share, revokedSessionCount: 0 };
	},
	"osShares/shares/delete": (input: { shareId: string }) => {
		const share = findLocalShareLink(input.shareId);
		share.revokedAt ??= now();
		for (const [key, links] of localShareLinks) {
			const kept = links.filter((link) => link.id !== share.id);
			if (kept.length !== links.length) localShareLinks.set(key, kept);
		}
		return { deleted: true };
	},
} satisfies Record<string, (input: never, origin: string) => unknown>;
