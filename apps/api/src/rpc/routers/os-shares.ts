import { implement } from "@orpc/server";
import {
	osShareEditRefusal,
	osSharesContract,
} from "@tedix/api-contract/contracts/os-shares";
import type { OsShareLink } from "@tedix/api-contract/contracts/os-shares";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listConnectionProviderNames } from "@tedix/db/queries/connection-providers";
import {
	addOsShareLinkInvitee,
	countActiveOsShareSessions,
	createOsShareLink,
	deleteOsShareLink,
	getScopedOsShareLink,
	listOsShareLinkInvitees,
	listOsShareEmailOpens,
	listOsShareLinks,
	removeOsShareLinkInvitee,
	restrictOsShareLink,
	revokeOsShareLink,
	updateOsShareLinkSettings,
} from "@tedix/db/queries/os-shares";
import { workspaceSkillCollaboration } from "../../services/workspace-skill-collaboration";
import {
	findTedixPersonByEmail,
	listOsWorkspaceOrganizationMemberRoles,
} from "@tedix/db/queries/os-collaborators";
import { getOrganizationProfile } from "@tedix/db/queries/organizations";
import {
	getOsGadget,
	getOsGadgetRevision,
	listOsGadgets,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsOutput } from "../../services/workspace-output-storage";
import { getOsOutputRevision } from "../../services/os-workspace-outputs";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	assertOsWorkspaceVisible,
	resolveOsWorkspaceOwnerCandidate,
} from "../../services/os-workspace-visibility";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access";
import { getRequestOrganizationMembership } from "../org-membership";
import { roleImpliesPermission } from "@tedix/auth/rbac";
import { listWorkspaceAccessHolders } from "../../services/os-workspace-collaborators";
import { shareAccessChange } from "../../lib/os-share-access-preview";
import { cutWorkspaceAppSessions } from "../../services/os-app-session-revocation";
import {
	getOsWorkspaceResource,
	listOsWorkspaceResources,
} from "@tedix/db/queries/os-workspaces/resources";
import { findKernelRuntimeRunForOutputRevision } from "@tedix/db/queries/kernel-run-lookups";
import { getRunSensitiveDataLatch } from "@tedix/db/queries/sensitive-data-latch";

import type {
	OsShareLinkInviteeRow,
	OsShareLinkRow,
} from "@tedix/db/schema/os-shares";
import { osShareTitleSlug } from "@tedix/api-contract/utils/share-slug";
import {
	isActive,
	linkWorkspaceId,
	stoppedByPrivateWorkspace,
} from "../../lib/os-share-guest-access";
import {
	generateOsSharePublicId,
	generateOsShareToken,
	hashOsShareToken,
	osShareUrl,
} from "../../lib/os-share-redemption";
import { workspaceShareSummary } from "../../lib/os-share-workspace-summary";
import { requireOrgId } from "../org-scope";
import {
	AUTHZ,
	userHoldsPermission,
	withAuthorization,
} from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_SHARES_AUDIT } from "../os-audit-shares";
import { resolveCreator } from "./os-workspaces-shared";
import { resolveWorkspaceResourceAvailability } from "../../services/os-workspace-resource-availability";

import { osShareReviewsRouter } from "./os-share-reviews";

const osSharesOs = implement(osSharesContract).$context<BaseContext>();
const authed = osSharesOs.use(withAuth).use(osAudit(OS_SHARES_AUDIT));
// Share links govern read access to tenant OS outputs, so they sit on the
// same two planes as the os-workspaces domain they expose: listing is os:read,
// minting/revoking a link is authoring authority over the shared output
// (os:author; settings:manage remains sufficient), plus the apps:read /
// apps:write machine scopes.
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);
// Changing who a live link reaches is for organization owners and admins,
// and for the people who run the private workspace the link's file is in.
// `requireAudienceLink` makes that check on the link itself.
const audienceOs = authed.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"requireAudienceLink: os:admin or settings:manage, or the owner or a build collaborator of the private workspace holding the link's file",
		},
		"apps:write",
	),
);

function queryDb(context: BaseContext) {
	return coreQueryDb(context.env);
}

/**
 * The organization's own OS host, where its share links resolve. Read once
 * per call; the slug never changes within one.
 */
async function shareUrlFor(
	context: BaseContext,
): Promise<(publicId: string, slug?: string) => string> {
	const organization = await getOrganizationProfile(
		queryDb(context),
		requireOrgId(context),
	);
	if (!organization)
		throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
	return (publicId, slug) =>
		osShareUrl(context.env, organization.slug, publicId, slug);
}

/** The title a link's readable address suffix is made from, or null when the resource is gone. */
async function shareLinkTitle(
	context: BaseContext,
	link: Pick<OsShareLinkRow, "organizationId" | "resourceType" | "resourceId">,
): Promise<string | null> {
	const db = queryDb(context);
	const organizationId = link.organizationId;
	if (link.resourceType === "output") {
		const output = await getOsOutput(db, {
			organizationId,
			outputId: link.resourceId,
		});
		return output?.title ?? null;
	}
	if (link.resourceType === "gadget") {
		const gadget = await getOsGadget(db, {
			organizationId,
			gadgetId: link.resourceId,
		});
		return gadget?.name ?? null;
	}
	const workspace = await getOsWorkspace(db, {
		organizationId,
		workspaceId: link.resourceId,
	});
	return workspace?.name ?? null;
}

/** Wire shape for one share link. The token hash never leaves the store. */
function mapShareLink(
	row: OsShareLinkRow,
	urlFor: (publicId: string, slug?: string) => string,
	title?: string | null,
	stoppedByPrivacy = false,
): OsShareLink {
	// Every row has a permanent id after the backfill migration; the create
	// path always sets one.
	const publicId = row.publicId ?? "";
	return {
		id: row.id,
		publicId,
		url: urlFor(publicId, osShareTitleSlug(title)),
		organizationId: row.organizationId,
		resourceType: row.resourceType,
		resourceId: row.resourceId,
		access: row.access,
		role: row.role,
		revisionMode: row.revisionMode,
		pinnedRevisionId: row.pinnedRevisionId,
		note: row.note,
		policyMaxRole: row.policyMaxRole,
		policyReason: row.policyReason,
		policyRestrictedAt: row.policyRestrictedAt,
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		revokedAt: row.revokedAt,
		disabledAt: row.disabledAt,
		...(stoppedByPrivacy ? { stoppedByPrivateWorkspace: true } : {}),
	};
}

/**
 * Bind the caller's organization into a resource lookup, or 404. `isPrivate`
 * says the resource sits in a private workspace the caller runs.
 */
async function requireResource(
	context: BaseContext,
	resourceType: "output" | "gadget" | "workspace",
	resourceId: string,
) {
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	if (resourceType === "output") {
		const output = await getOsOutput(db, {
			organizationId,
			outputId: resourceId,
		});
		if (!output) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return {
			resource: output,
			title: output.title,
			isPrivate: await requireWorkspaceAuthority(
				context,
				output.workspaceId,
				"OS output not found",
			),
		};
	}
	if (resourceType === "gadget") {
		const gadget = await getOsGadget(db, {
			organizationId,
			gadgetId: resourceId,
		});
		if (!gadget) throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		return {
			resource: gadget,
			title: gadget.name,
			isPrivate: await requireWorkspaceAuthority(
				context,
				gadget.workspaceId,
				"OS app not found",
			),
		};
	}
	const workspace = await getOsWorkspace(db, {
		organizationId,
		workspaceId: resourceId,
	});
	if (!workspace) {
		throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	}
	if (
		await requireWorkspaceAuthority(
			context,
			workspace.id,
			"OS workspace not found",
		)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A private workspace has no link of its own. Invite people to it, or share one file or app from it.",
		);
	return { resource: workspace, title: workspace.name, isPrivate: false };
}

/**
 * Sharing from a private workspace is for the people who run it: its owner
 * and its build collaborators. Anyone else gets NOT_FOUND, so they cannot
 * learn the workspace or its links exist. Returns whether it is private.
 */
async function requireWorkspaceAuthority(
	context: BaseContext,
	workspaceId: string | null,
	message: string,
): Promise<boolean> {
	if (!workspaceId) return false;
	const workspace = await getOsWorkspace(queryDb(context), {
		organizationId: requireOrgId(context),
		workspaceId,
	});
	if (!workspace || workspace.visibility !== "private") return false;
	await assertOsWorkspaceVisible(context, workspace, message);
	return true;
}

/**
 * One link in the caller's organization, or NOT_FOUND. A link to something in
 * a private workspace answers only the people who run that workspace.
 * `stopped` says the workspace's privacy keeps the link from opening.
 */
async function requireLink(context: BaseContext, shareId: string) {
	const db = queryDb(context);
	const link = await getScopedOsShareLink(db, {
		organizationId: requireOrgId(context),
		shareLinkId: shareId,
	});
	if (!link) throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
	const isPrivate = await requireWorkspaceAuthority(
		context,
		await linkWorkspaceId(db, link),
		"OS share link not found",
	);
	return {
		link,
		isPrivate,
		stopped:
			isPrivate && stoppedByPrivateWorkspace(link, { visibility: "private" }),
	};
}

/**
 * `requireLink` for a change to who the link reaches: an organization owner
 * or admin, or whoever runs the private workspace the link's file is in.
 */
async function requireAudienceLink(context: BaseContext, shareId: string) {
	const found = await requireLink(context, shareId);
	const permissions = ["os:admin", "settings:manage"] as const;
	let allowed = found.isPrivate;
	if (context.authType === "user") {
		allowed ||= permissions.some((permission) =>
			userHoldsPermission(context, permission),
		);
	} else {
		const callerId = await resolveOsWorkspaceOwnerCandidate(context);
		allowed = false;
		if (callerId) {
			if (found.isPrivate) {
				const workspaceId = await linkWorkspaceId(queryDb(context), found.link);
				allowed =
					workspaceId !== null &&
					(await readWorkspaceSessionRole(
						queryDb(context),
						workspaceId,
						callerId,
					)) === "build";
			} else {
				const member = await getRequestOrganizationMembership(
					context,
					requireOrgId(context),
					callerId,
				);
				allowed =
					member?.status === "active" &&
					permissions.some(
						(permission) =>
							roleImpliesPermission([member.role], permission) ||
							member.customPermissions?.includes(permission),
					);
			}
		}
	}
	if (!allowed)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an organization owner or admin can change who this link reaches",
		);
	return found;
}

async function requirePinnedRevision(
	context: BaseContext,
	resourceType: "output" | "gadget" | "workspace",
	resourceId: string,
	revisionId: string | undefined,
): Promise<string | null> {
	if (resourceType === "workspace") return null;
	if (!revisionId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Pinned share requires a revision",
		);
	}
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	if (resourceType === "output") {
		const revision = await getOsOutputRevision(db, {
			organizationId,
			revisionId,
		});
		if (!revision || revision.outputId !== resourceId) {
			throw createError(ErrorCodes.NOT_FOUND, "OS output revision not found");
		}
		return revision.id;
	}
	const revision = await getOsGadgetRevision(db, {
		organizationId,
		revisionId,
	});
	if (!revision || revision.gadgetId !== resourceId) {
		throw createError(ErrorCodes.NOT_FOUND, "OS app revision not found");
	}
	return revision.id;
}

async function pinnedWorkspaceSnapshot(
	context: BaseContext,
	workspaceId: string,
) {
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	const workspace = await getOsWorkspace(db, { organizationId, workspaceId });
	if (!workspace)
		throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	const gadgets = await listOsGadgets(db, organizationId, {
		workspaceId,
		status: "active",
		limit: 200,
	});
	const items = await Promise.all(
		gadgets.map(async (gadget) => {
			const revision = gadget.currentRevisionId
				? await getOsGadgetRevision(db, {
						organizationId,
						revisionId: gadget.currentRevisionId,
					})
				: null;
			return {
				id: gadget.id,
				name: gadget.name,
				description: gadget.description,
				revision: revision
					? {
							id: revision.id,
							revision: revision.revision,
							manifest: JSON.parse(revision.manifest),
						}
					: null,
			};
		}),
	);
	return JSON.stringify({
		workspace: {
			id: workspace.id,
			name: workspace.name,
			description: workspace.description,
		},
		gadgets: items,
	});
}

async function requireShareableOutputRevision(
	context: BaseContext,
	outputId: string,
	revisionId: string | null,
) {
	const organizationId = requireOrgId(context);
	const output = await getOsOutput(queryDb(context), {
		organizationId,
		outputId,
	});
	const selectedRevisionId = revisionId ?? output?.currentRevisionId;
	const revision = selectedRevisionId
		? await getOsOutputRevision(queryDb(context), {
				organizationId,
				revisionId: selectedRevisionId,
			})
		: null;
	if (!revision?.accessEnvelope) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"We can't tell where this version's content came from, so it can't be shared",
		);
	}
	let rawEnvelope: unknown;
	try {
		rawEnvelope = JSON.parse(revision.accessEnvelope);
	} catch {
		rawEnvelope = null;
	}
	const parsed = OsDerivedAccessEnvelopeSchema.safeParse(rawEnvelope);
	if (!parsed.success) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This version's source record is damaged, so it can't be shared",
		);
	}
	await requireUnlatchedAuthoringRun(context, outputId, revision.id);
	for (const source of parsed.data.sources) {
		const resource = await getOsWorkspaceResource(queryDb(context), {
			organizationId,
			workspaceId: source.workspaceId,
			resourceId: source.workspaceResourceId,
		});
		if (
			!resource ||
			resource.status !== "active" ||
			resource.connectionScope !== source.connectionScope ||
			resource.providerId !== source.providerId ||
			resource.resourceType !== source.resourceType ||
			resource.providerResourceId !== source.providerResourceId
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Something this version was made from is no longer available, so it can't be shared",
			);
		}
		const availability = await resolveWorkspaceResourceAvailability(context, {
			...resource,
			requiredScopes: source.requiredScopes,
		});
		if (availability.status !== "available") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"An account this version was made from can't be checked right now, so it can't be shared",
			);
		}
	}
}

/**
 * A share link is public egress. When the Home run that saved this version
 * read data marked sensitive, the link waits until an owner or admin reviews
 * the run and clears its lock.
 */
async function requireUnlatchedAuthoringRun(
	context: BaseContext,
	outputId: string,
	revisionId: string,
): Promise<void> {
	const organizationId = requireOrgId(context);
	const run = await findKernelRuntimeRunForOutputRevision(queryDb(context), {
		organizationId,
		outputId,
		revisionId,
	});
	if (!run) return;
	const state = await getRunSensitiveDataLatch(context.db, {
		organizationId,
		runRef: { kind: "kernel_run", id: run.id },
	});
	if (!state.latch) return;
	throw createError(
		ErrorCodes.BAD_REQUEST,
		`This version can't be shared yet: the run that made it read data marked sensitive (${state.latch.source.toolId}). An owner or admin reviews that run and clears its sensitive-data lock (clear_run_sensitive_data_latch for kernel_run ${run.id}); then try again.`,
	);
}

const sharesCreate = authorOs.shares.create.handler(
	async ({ input, context }) => {
		const { resource, title, isPrivate } = await requireResource(
			context,
			input.resourceType,
			input.resourceId,
		);
		if (input.expiresAt !== undefined) {
			const expiry = Date.parse(input.expiresAt);
			if (!Number.isFinite(expiry) || expiry <= Date.now()) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"expiresAt must be a future timestamp",
				);
			}
		}
		const creator = resolveCreator(context);
		const pinnedRevisionId =
			input.revisionMode === "pinned"
				? await requirePinnedRevision(
						context,
						input.resourceType,
						input.resourceId,
						input.pinnedRevisionId,
					)
				: null;
		const pinnedSnapshot =
			input.revisionMode === "pinned" && input.resourceType === "workspace"
				? await pinnedWorkspaceSnapshot(context, input.resourceId)
				: null;
		if (input.resourceType === "output") {
			await requireShareableOutputRevision(
				context,
				input.resourceId,
				pinnedRevisionId,
			);
		}
		const token = generateOsShareToken();
		const urlFor = await shareUrlFor(context);
		const row = await createOsShareLink(queryDb(context), {
			id: crypto.randomUUID(),
			publicId: generateOsSharePublicId(),
			organizationId: resource.organizationId,
			resourceType: input.resourceType,
			resourceId: resource.id,
			tokenHash: await hashOsShareToken(token),
			access: input.access,
			role: input.role,
			revisionMode: input.revisionMode,
			pinnedRevisionId,
			pinnedSnapshot,
			note: input.note ?? null,
			policyMaxRole: null,
			policyReason: null,
			policyRestrictedAt: null,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: new Date().toISOString(),
			expiresAt: input.expiresAt ?? null,
			revokedAt: null,
			standalone: isPrivate ? true : null,
		});
		// The plaintext token exists only in this response — never again.
		return { share: mapShareLink(row, urlFor, title), token };
	},
);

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
	const resources = await listOsWorkspaceResources(db, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		status: "active",
		limit: 200,
	});
	const names = await listConnectionProviderNames(
		db,
		resources
			.filter(
				(row) =>
					row.connectionScope === "user" &&
					row.slot !== null &&
					slots.has(row.slot),
			)
			.map((row) => row.providerId),
	);
	return [...new Set(names.values())].sort((a, b) => a.localeCompare(b));
}

const sharesList = readOs.shares.list.handler(async ({ input, context }) => {
	const { resource, title, isPrivate } = await requireResource(
		context,
		input.resourceType,
		input.resourceId,
	);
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
		mapShareLink(row, urlFor, title, stopped(row)),
	);
	if (input.resourceType === "workspace") {
		return {
			items,
			...(await workspaceShareSummary(db, {
				organizationId: resource.organizationId,
				workspaceId: resource.id,
			})),
		};
	}
	if (
		input.resourceType !== "gadget" ||
		!("currentRevisionId" in resource) ||
		!resource.workspaceId
	)
		return { items };
	const { guestAppRefusalForApp } =
		await import("../../lib/os-share-app-runtime");
	const now = new Date().toISOString();
	const primaryLink = rows.find(
		(row) =>
			!row.revokedAt && (row.disabledAt || stopped(row) || isActive(row, now)),
	);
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
});

const sharesPreviewRevoke = readOs.shares.previewRevoke.handler(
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

/**
 * Say what a change would do before it is made: who the link stops reaching
 * and who it starts reaching. Reads only; the change itself goes through its
 * own procedure and its own checks.
 */
const sharesPreviewChange = authorOs.shares.previewChange.handler(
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
				? await countActiveOsShareSessions(db, link.id, now)
				: 0,
		};
	},
);

const sharesRevoke = authorOs.shares.revoke.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		await requireLink(context, input.shareId);
		const revokedSessionCount = await countActiveOsShareSessions(
			db,
			input.shareId,
			new Date().toISOString(),
		);
		const row = await revokeOsShareLink(db, {
			organizationId,
			shareLinkId: input.shareId,
		});
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
		}
		await cutShareLinkAppSessions(context, db, row);
		return {
			share: mapShareLink(
				row,
				await shareUrlFor(context),
				await shareLinkTitle(context, row),
			),
			revokedSessionCount,
		};
	},
);

/**
 * Turn a link off and back on, keeping the same address. Off revokes live
 * sessions but stays reversible; back on revives the same public id, so
 * bookmarks and copied addresses never change.
 */
const sharesSetDisabled = authorOs.shares.setDisabled.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: current, isPrivate } = await requireLink(
			context,
			input.shareId,
		);
		if (current.revokedAt)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This link was deleted. Make a new link instead.",
			);
		const disabledAt = input.disabled
			? (current.disabledAt ?? new Date().toISOString())
			: null;
		// Turning a file's or app's link on inside a private workspace is the
		// deliberate act that lets it open while the workspace stays private.
		const standalone =
			!input.disabled && isPrivate && current.resourceType !== "workspace"
				? true
				: current.standalone;
		const result = await updateOsShareLinkSettings(db, {
			organizationId,
			shareLinkId: current.id,
			set: { disabledAt, standalone },
			endSessions: input.disabled && current.disabledAt === null,
		});
		if (!result)
			throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
		if (input.disabled)
			await cutShareLinkAppSessions(context, db, result.share);
		return {
			share: mapShareLink(
				result.share,
				await shareUrlFor(context),
				await shareLinkTitle(context, result.share),
			),
			revokedSessionCount: result.revokedSessionCount,
		};
	},
);

const ROLE_RANK = { viewer: 0, use: 1, edit: 2, build: 3 } as const;

/**
 * Edit an active link without minting a new token. Organization owners and
 * admins may change who a live link reaches, and so may the people who run
 * the private workspace its file is in.
 */
const sharesUpdate = audienceOs.shares.update.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: current } = await requireAudienceLink(context, input.shareId);
		if (current.revokedAt)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This link was deleted. Make a new link instead.",
			);
		const role = input.role ?? current.role;
		const guestGrants =
			input.guestSkillReadSlots === undefined
				? undefined
				: await (
						await import("../../services/os-share-skill-read-grants")
					).prepareGuestSkillReadGrants(
						context,
						{ ...current, role, access: input.access ?? current.access },
						input.guestSkillReadSlots,
					);
		if ((current.resourceType === "output") !== (role === "viewer"))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				current.resourceType === "output"
					? "Output shares are read-only viewer links"
					: "App and workspace shares use the use, edit or build role",
			);
		// Checked against what the link becomes: widening the audience of a
		// link people can edit through is refused, never silently allowed.
		const editRefusal = osShareEditRefusal({
			resourceType: current.resourceType,
			access: input.access ?? current.access,
			role,
		});
		if (editRefusal) throw createError(ErrorCodes.BAD_REQUEST, editRefusal);
		const expiresAt =
			input.expiresAt === undefined ? current.expiresAt : input.expiresAt;
		if (input.expiresAt) {
			const expiry = Date.parse(input.expiresAt);
			if (!Number.isFinite(expiry) || expiry <= Date.now())
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"expiresAt must be a future timestamp",
				);
		}
		const note =
			input.note === undefined ? current.note : input.note?.trim() || null;
		const access = input.access ?? current.access;
		const narrowed = ROLE_RANK[role] < ROLE_RANK[current.role];
		// Anyone who opened the link under a wider audience must come back
		// through the new one; widening to anyone_with_link cuts nobody off.
		const audienceChanged =
			access !== current.access && access !== "anyone_with_link";
		const expiresSooner =
			expiresAt !== null &&
			(current.expiresAt === null ||
				Date.parse(expiresAt) < Date.parse(current.expiresAt));
		const endSessions = narrowed || audienceChanged || expiresSooner;
		const result = await updateOsShareLinkSettings(db, {
			organizationId,
			shareLinkId: current.id,
			set: { role, access, note, expiresAt },
			endSessions,
		});
		if (!result)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This link was deleted. Make a new link instead.",
			);
		if (guestGrants !== undefined)
			await workspaceSkillCollaboration({
				operation: "setShareGrants",
				params: {
					organizationId,
					workspaceId: guestGrants.workspaceId,
					gadgetId: guestGrants.gadgetId,
					shareLinkId: current.id,
				},
				grants: guestGrants.grants,
			});
		if (endSessions || guestGrants !== undefined)
			await cutShareLinkAppSessions(context, db, result.share);
		return {
			share: mapShareLink(
				result.share,
				await shareUrlFor(context),
				await shareLinkTitle(context, result.share),
			),
			revokedSessionCount: result.revokedSessionCount,
		};
	},
);

const sharesRestrict = authorOs.shares.restrict.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: current } = await requireLink(context, input.shareId);
		if (ROLE_RANK[input.maxRole] > ROLE_RANK[current.role]) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Policy restriction cannot widen the authored share role",
			);
		}
		const result = await restrictOsShareLink(db, {
			organizationId,
			shareLinkId: input.shareId,
			maxRole: input.maxRole,
			reason: input.reason,
		});
		if (!result) {
			const latest = await getScopedOsShareLink(db, {
				organizationId,
				shareLinkId: input.shareId,
			});
			if (!latest)
				throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Policy restriction cannot clear or widen the current ceiling",
			);
		}
		await cutShareLinkAppSessions(context, db, result.share);
		return {
			share: mapShareLink(
				result.share,
				await shareUrlFor(context),
				await shareLinkTitle(context, result.share),
			),
			revokedSessionCount: result.revokedSessionCount,
		};
	},
);

/**
 * A guest who opened a runtime app through this link may still hold a signed
 * app session or be inside a call; the workspace's app host refuses sessions
 * minted for the link up to now and restarts its apps.
 */
async function cutShareLinkAppSessions(
	context: BaseContext,
	db: ReturnType<typeof queryDb>,
	link: OsShareLinkRow,
) {
	if (link.resourceType !== "gadget") return;
	const gadget = await getOsGadget(db, {
		organizationId: link.organizationId,
		gadgetId: link.resourceId,
	});
	if (!gadget) return;
	await cutWorkspaceAppSessions(context.env, {
		organizationId: link.organizationId,
		workspaceId: gadget.workspaceId,
		principalIds: [link.id],
	});
}

const sharesDelete = audienceOs.shares.delete.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const { link: row } = await requireAudienceLink(context, input.shareId);
		// Delete is the permanent counterpart to turning a link off: stamp the
		// terminal revocation and cut sessions before removing the row.
		if (!row.revokedAt) {
			const revoked = await revokeOsShareLink(db, {
				organizationId,
				shareLinkId: row.id,
			});
			if (revoked) await cutShareLinkAppSessions(context, db, revoked);
		}
		if (row.resourceType === "gadget") {
			const workspaceId = await linkWorkspaceId(db, row);
			if (workspaceId)
				await workspaceSkillCollaboration({
					operation: "setShareGrants",
					params: {
						organizationId,
						workspaceId,
						gadgetId: row.resourceId,
						shareLinkId: row.id,
					},
					grants: [],
				});
		}
		const removed = await deleteOsShareLink(db, {
			organizationId,
			shareLinkId: row.id,
		});
		if (!removed)
			throw createError(ErrorCodes.NOT_FOUND, "OS share link not found");
		return { deleted: true as const };
	},
);

function mapInvitee(row: OsShareLinkInviteeRow) {
	return {
		id: row.id,
		shareLinkId: row.shareLinkId,
		email: row.email,
		userId: row.userId,
		name: row.name,
		addedByKind: row.addedByKind,
		addedById: row.addedById,
		addedAt: row.addedAt,
	};
}

/** An active link in the caller's organization, or NOT_FOUND. */
async function requireActiveShareLink(context: BaseContext, shareId: string) {
	const { link: row } = await requireAudienceLink(context, shareId);
	if (row.revokedAt)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This link was deleted. Make a new link instead.",
		);
	return row;
}

// The invite list decides who a live link reaches, so it sits with the other
// audience edits; reading it needs the same authority.
const inviteesList = audienceOs.shares.invitees.list.handler(
	async ({ input, context }) => {
		const link = await requireActiveShareLink(context, input.shareId);
		const rows = await listOsShareLinkInvitees(queryDb(context), {
			organizationId: link.organizationId,
			shareLinkId: link.id,
		});
		return {
			items: rows.map(mapInvitee),
			opens: await listOsShareEmailOpens(queryDb(context), {
				organizationId: link.organizationId,
				shareLinkId: link.id,
			}),
		};
	},
);

const inviteesAdd = audienceOs.shares.invitees.add.handler(
	async ({ input, context }) => {
		const link = await requireActiveShareLink(context, input.shareId);
		const db = queryDb(context);
		const person = await findTedixPersonByEmail(db, input.email);
		const creator = resolveCreator(context);
		const row = await addOsShareLinkInvitee(db, {
			id: crypto.randomUUID(),
			organizationId: link.organizationId,
			shareLinkId: link.id,
			email: input.email,
			userId: person?.userId ?? null,
			name: person?.name ?? null,
			addedByKind: creator.kind,
			addedById: creator.id,
			addedAt: new Date().toISOString(),
		});
		return { invitee: mapInvitee(row) };
	},
);

const inviteesRemove = audienceOs.shares.invitees.remove.handler(
	async ({ input, context }) => {
		const link = await requireActiveShareLink(context, input.shareId);
		const removed = await removeOsShareLinkInvitee(queryDb(context), {
			organizationId: link.organizationId,
			shareLinkId: link.id,
			inviteeId: input.inviteeId,
		});
		return { removed };
	},
);

export const osSharesContractRouter = osSharesOs.router({
	reviews: osShareReviewsRouter,
	shares: {
		create: sharesCreate,
		list: sharesList,
		update: sharesUpdate,
		previewRevoke: sharesPreviewRevoke,
		previewChange: sharesPreviewChange,
		revoke: sharesRevoke,
		setDisabled: sharesSetDisabled,
		restrict: sharesRestrict,
		delete: sharesDelete,
		invitees: {
			list: inviteesList,
			add: inviteesAdd,
			remove: inviteesRemove,
		},
	},
});
