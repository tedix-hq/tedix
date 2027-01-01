/** Who may open a Tedix OS share link: link state, roles and the guest boundary. */

import type { OsShareGuestRefusal } from "@tedix/api-contract/schemas/os-share-open";
import type { OsShareRole } from "@tedix/api-contract/schemas/os-share-links";
import {
	type OsDerivedAccessEnvelope,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { AppRuntimeConfigSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import { isInOutputFolder } from "@tedix/api-contract/utils/os-output-folder";
import {
	appRuntimeGuestRefusal,
	type AppRuntimeGuestRefusal,
	type AppRuntimeGuestSlot,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import {
	getOsShareCreatorName,
	getOsShareMemberEmail,
	isOsShareLinkInvitee,
	listOsShareFileRoles,
	isOsShareEmailInvited,
} from "@tedix/db/queries/os-share-guests";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsReviewBatch } from "@tedix/db/queries/os-review-batches";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	getOsOutput,
	readOutputRevisionRow,
} from "../services/workspace-output-storage-reads";
import {
	readFullOutputRevision,
	readStoredOutputRevision,
} from "../services/workspace-output-revisions";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { approvedGuestSkillRead } from "../services/os-share-skill-read-grants";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";

const ROLE_RANK: Record<OsShareRole, number> = {
	viewer: 0,
	use: 1,
	edit: 2,
	build: 3,
};

/** Anonymous attribution uses a display name only, never an address stored as a name. */
export async function publicShareSenderName(
	db: DbQueryClient,
	link: Pick<
		OsShareLinkRow,
		"organizationId" | "createdByKind" | "createdById"
	>,
): Promise<string | null> {
	const name = (
		await getOsShareCreatorName(db, link, {
			personOnly: link.createdByKind === "user",
		})
	)?.trim();
	return name && !name.includes("@") ? name : null;
}

export function isActive(link: OsShareLinkRow, now: string): boolean {
	return (
		// A chat link opens only through the guest chat routes, never these.
		link.resourceType !== "chat" &&
		link.revokedAt === null &&
		link.disabledAt === null &&
		(link.expiresAt === null || link.expiresAt > now)
	);
}

export function isGuestReviewLink(link: OsShareLinkRow): boolean {
	return (
		link.resourceType === "gadget" &&
		link.role === "viewer" &&
		link.access === "anyone_with_link" &&
		link.policyMaxRole === null
	);
}

/** A review link publishes only the latest explicitly approved packet. */
export async function guestReviewBatch(
	db: DbQueryClient,
	link: OsShareLinkRow,
) {
	if (!isGuestReviewLink(link)) return null;
	const batch = await getOsReviewBatch(db, link.organizationId, link.id);
	if (!batch || readOutputSources(batch.accessEnvelope)?.length !== 0)
		return null;
	const gadget = await getOsGadget(db, {
		organizationId: link.organizationId,
		gadgetId: link.resourceId,
	});
	if (gadget?.status !== "active") return null;
	const workspace = await getOsWorkspace(db, {
		organizationId: link.organizationId,
		workspaceId: gadget.workspaceId,
	});
	if (
		workspace?.status !== "active" ||
		stoppedByPrivateWorkspace(link, workspace)
	)
		return null;
	return batch;
}

export function effectiveRole(link: OsShareLinkRow): OsShareRole {
	if (!link.policyMaxRole) return link.role;
	return ROLE_RANK[link.policyMaxRole] < ROLE_RANK[link.role]
		? link.policyMaxRole
		: link.role;
}

export type AuthorizeOsShareRecipient = (
	link: OsShareLinkRow,
	effectiveRole: OsShareRole,
	accessEnvelope?: OsDerivedAccessEnvelope,
) => Promise<boolean>;

/**
 * Who is opening the link, from their own signed-in session, or null when
 * the request carries no valid user credential. Identity only: it proves no
 * membership, so `invited` links check it against their invite list.
 */
export type IdentifyOsShareRecipient = () => Promise<{
	userId: string;
	email: string | null;
} | null>;

export type CanReadOsShareFile = (link: OsShareLinkRow) => Promise<boolean>;

/** An invitation or the caller's own permission to read this file in Tedix. */
export async function hasInvitedShareAccess(
	db: DbQueryClient,
	link: OsShareLinkRow,
	identity: Awaited<ReturnType<IdentifyOsShareRecipient>>,
	canReadFile?: CanReadOsShareFile,
): Promise<boolean> {
	if (!identity) return false;
	return (
		(await isOsShareLinkInvitee(db, { link, ...identity })) ||
		(link.resourceType === "output" &&
			canReadFile !== undefined &&
			(await canReadFile(link)))
	);
}

/**
 * True when a private workspace stops this link. A link to one file, folder or app
 * that was made, or turned back on, while its workspace was private
 * (`standalone`) keeps opening; every other link stops, and a private
 * workspace never has a link of its own.
 */
export function stoppedByPrivateWorkspace(
	link: Pick<OsShareLinkRow, "resourceType" | "standalone">,
	workspace: { visibility: string } | null | undefined,
): boolean {
	if (workspace?.visibility !== "private") return false;
	return link.resourceType === "workspace" || link.standalone !== true;
}

/** The workspace a link's resource lives in, or null for a workspace-less output. */
export async function linkWorkspaceId(
	db: DbQueryClient,
	link: OsShareLinkRow,
): Promise<string | null> {
	if (
		link.resourceType === "workspace" ||
		link.resourceType === "folder" ||
		link.resourceType === "selection"
	)
		return link.resourceId;
	if (link.resourceType === "output") {
		const output = await getOsOutput(db, {
			organizationId: link.organizationId,
			outputId: link.resourceId,
		});
		return output?.workspaceId ?? null;
	}
	const gadget = await getOsGadget(db, {
		organizationId: link.organizationId,
		gadgetId: link.resourceId,
	});
	return gadget?.workspaceId ?? null;
}

/** The revision a link opens: the pinned one, else the app's current one. */
export function guestAppRevisionId(
	link: OsShareLinkRow,
	gadget: { currentRevisionId: string | null },
): string | null {
	return link.revisionMode === "pinned"
		? link.pinnedRevisionId
		: gadget.currentRevisionId;
}

/**
 * True when a link admits a guest without an account: a `use` link to an
 * app that runs its own code, whose client runs in the OS sandbox and whose
 * server calls go through the guest routes with the `use` role only. Viewer
 * links show nothing, build links keep their authenticated recipient check,
 * and apps that render through a connected account keep theirs too.
 */
export async function linkAdmitsGuest(
	db: DbQueryClient,
	link: OsShareLinkRow,
): Promise<boolean> {
	// An edit link opens the same way; whether its visitor may save is decided
	// per call. A build link that policy limited to edit stays a member's link.
	const role = effectiveRole(link);
	if (
		link.resourceType !== "gadget" ||
		!(role === "use" || (role === "edit" && link.role === "edit"))
	)
		return false;
	const gadget = await getOsGadget(db, {
		organizationId: link.organizationId,
		gadgetId: link.resourceId,
	});
	if (!gadget || gadget.status !== "active") return false;
	const revisionId = guestAppRevisionId(link, gadget);
	const revision = revisionId
		? await getOsGadgetRevision(db, {
				organizationId: link.organizationId,
				revisionId,
			})
		: null;
	if (!revision || revision.gadgetId !== gadget.id) return false;
	try {
		return isAppRuntimeManifest(
			OsGadgetManifestSchema.parse(JSON.parse(revision.manifest)),
		);
	} catch {
		return false;
	}
}

/**
 * True when a workspace link opens for a visitor without an account: an
 * "Anyone with the link" link below `build`. The visitor reads what is in the
 * workspace and nothing else; `build` keeps its signed-in recipient check.
 */
export function workspaceLinkAdmitsGuest(link: OsShareLinkRow): boolean {
	return (
		link.resourceType === "workspace" &&
		(link.access === "anyone_with_link" || link.access === "invited") &&
		effectiveRole(link) !== "build"
	);
}

/** The app revision a workspace link opens: the pinned snapshot's, else the app's current one. */
export function workspaceLinkAppRevisionId(
	link: OsShareLinkRow,
	gadget: { id: string; currentRevisionId: string | null },
): string | null {
	if (link.revisionMode !== "pinned") return gadget.currentRevisionId;
	try {
		const snapshot = JSON.parse(link.pinnedSnapshot ?? "") as {
			gadgets?: Array<{ id: string; revision: { id: string } | null }>;
		};
		return (
			snapshot.gadgets?.find((item) => item.id === gadget.id)?.revision?.id ??
			null
		);
	} catch {
		return null;
	}
}

/** Whether a living workspace or folder link lists the file at `folderPath`. */
export function linkListsFilesIn(
	link: OsShareLinkRow,
	folderPath: string | null,
): boolean {
	if (link.revisionMode === "pinned") return false;
	return (
		link.resourceType === "workspace" ||
		(link.resourceType === "folder" &&
			isInOutputFolder(folderPath, link.folderPath))
	);
}

export type WorkspaceScope = { organizationId: string; workspaceId: string };

export function guestAppGrants<
	T extends { slot: string; operations: readonly string[] },
>(grants: readonly T[], config: unknown): T[] {
	const parsed = AppRuntimeConfigSchema.safeParse(config).data;
	const privateOutputSlots = new Set([
		...(parsed?.privateOutputSlots ?? []),
		...(parsed?.privateDocumentSlots ?? []),
	]);
	return grants.filter(
		({ slot, operations }) =>
			!privateOutputSlots.has(slot) ||
			!operations.every((operation) => operation.startsWith("outputs.")),
	);
}

/** The current revision of an Output active in the workspace, with the sources it was made from; null sources means they cannot be verified. */
export async function currentOutputSources(
	db: DbQueryClient,
	scope: WorkspaceScope,
	outputId: string,
	readBody: boolean | "metadata" = "metadata",
) {
	const output = await getOsOutput(db, {
		organizationId: scope.organizationId,
		outputId,
	});
	if (
		!output ||
		output.workspaceId !== scope.workspaceId ||
		output.status !== "active" ||
		!output.currentRevisionId
	)
		return null;
	// Access envelopes live on the row; checking access must not read or migrate bodies.
	const revision = await (
		readBody === "metadata"
			? readOutputRevisionRow
			: readBody || output.kind !== "sheet"
				? readFullOutputRevision
				: readStoredOutputRevision
	)(db, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		revisionId: output.currentRevisionId,
	});
	if (!revision || revision.outputId !== output.id) return null;
	return {
		output,
		revision,
		sources: readOutputSources(revision.accessEnvelope),
	};
}

/** Missing or malformed envelopes cannot establish guest access. */
export function readOutputSources(accessEnvelope: string | null) {
	let envelope: unknown = null;
	try {
		envelope = JSON.parse(accessEnvelope ?? "null");
	} catch {}
	const parsed = OsDerivedAccessEnvelopeSchema.safeParse(envelope);
	return parsed.success ? parsed.data.sources : null;
}

/** The current revision of an Output, when it is active in the workspace and carries no connected data. */
export async function shareableOutputRevision(
	db: DbQueryClient,
	scope: WorkspaceScope,
	outputId: string,
	readBody: boolean | "metadata" = true,
) {
	const current = await currentOutputSources(db, scope, outputId, readBody);
	if (current?.sources?.length !== 0) return null;
	return { output: current.output, revision: current.revision };
}

/** What the workspace holds in the slots an app is granted. */
export async function grantedSlotResources(
	db: DbQueryClient,
	scope: WorkspaceScope,
	grants: ReadonlyArray<{ slot: string }>,
): Promise<OsWorkspaceResourceRow[]> {
	if (grants.length === 0) return [];
	return listOsWorkspaceResources(db, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		status: "active",
		slots: grants.map((grant) => grant.slot),
	});
}

/**
 * For the share dialog: why people without an account cannot open this app's
 * current revision through a link, null when they can, undefined when it has
 * no revision. An app that does not run its own code renders through Tedix
 * skills and the builder's connected accounts, so it always needs sign-in.
 */
export async function guestAppRefusalForApp(
	db: DbQueryClient,
	app: {
		id: string;
		organizationId: string;
		workspaceId: string;
		currentRevisionId: string | null;
	},
	shareLinkIds: readonly string[] = [],
): Promise<OsShareGuestRefusal | null | undefined> {
	if (!app.currentRevisionId) return undefined;
	const revision = await getOsGadgetRevision(db, {
		organizationId: app.organizationId,
		revisionId: app.currentRevisionId,
	});
	if (!revision || revision.gadgetId !== app.id) return undefined;
	let manifest;
	try {
		manifest = OsGadgetManifestSchema.parse(JSON.parse(revision.manifest));
	} catch {
		return { reason: "not_runtime_app" };
	}
	if (!isAppRuntimeManifest(manifest)) return { reason: "not_runtime_app" };
	for (const shareLinkId of shareLinkIds) {
		if (
			!(await guestAppRefusal(
				db,
				{ ...app, gadgetId: app.id, revisionId: revision.id, shareLinkId },
				guestAppGrants(manifest.resourceGrants ?? [], manifest.config),
			))
		)
			return null;
	}
	return guestAppRefusal(
		db,
		app,
		guestAppGrants(manifest.resourceGrants ?? [], manifest.config),
	);
}

/**
 * Why guests may not open this app, or null when they may. Every granted slot
 * must be bound to an Output in the workspace that carries no data from
 * connected accounts; see `appRuntimeGuestRefusal`. `resources` are the
 * granted slots' rows when the caller already read them.
 */
export async function guestAppRefusal(
	db: DbQueryClient,
	scope: WorkspaceScope & {
		gadgetId?: string;
		revisionId?: string;
		shareLinkId?: string;
	},
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>,
	resources?: readonly OsWorkspaceResourceRow[],
): Promise<AppRuntimeGuestRefusal | null> {
	if (grants.length === 0) return null;
	const bound = resources ?? (await grantedSlotResources(db, scope, grants));
	const slots = new Map<string, AppRuntimeGuestSlot>();
	const remaining = [];
	const checked = await Promise.all(
		grants.map(
			async (
				grant,
			): Promise<{
				grant: (typeof grants)[number];
				slot?: AppRuntimeGuestSlot;
			} | null> => {
				if (
					scope.gadgetId &&
					scope.revisionId &&
					scope.shareLinkId &&
					grant.operations.length === 1 &&
					grant.operations[0] === "skills.read" &&
					(await approvedGuestSkillRead(
						db,
						{
							...scope,
							gadgetId: scope.gadgetId,
							revisionId: scope.revisionId,
							shareLinkId: scope.shareLinkId,
						},
						grant.slot,
						bound,
					))
				)
					return null;
				const resource = bound.find((row) => row.slot === grant.slot);
				if (!resource) return { grant };
				return {
					grant,
					slot:
						resource.providerId === "tedix" &&
						resource.resourceType === "output"
							? {
									kind: "output",
									shareable: Boolean(
										await shareableOutputRevision(
											db,
											scope,
											resource.providerResourceId,
											"metadata",
										),
									),
								}
							: { kind: "other" },
				};
			},
		),
	);
	for (const result of checked) {
		if (!result) continue;
		remaining.push(result.grant);
		if (result.slot) slots.set(result.grant.slot, result.slot);
	}
	return appRuntimeGuestRefusal(remaining, slots);
}

/** Whether a visitor without an account may run an app with this manifest. */
export async function appRunsForGuests(
	db: DbQueryClient,
	scope: WorkspaceScope,
	manifest: unknown,
	resources?: readonly OsWorkspaceResourceRow[],
): Promise<boolean> {
	const parsed = OsGadgetManifestSchema.safeParse(manifest);
	if (!parsed.success || !isAppRuntimeManifest(parsed.data)) return false;
	return !(await guestAppRefusal(
		db,
		scope,
		guestAppGrants(parsed.data.resourceGrants ?? [], parsed.data.config),
		resources,
	));
}

/**
 * The recipient boundary, re-run on every read. The link's access mode comes
 * first: `organization` needs a member of the link's organization and
 * `invited` needs an invitation or existing file access; `anyone_with_link` keeps the
 * guest scope. Then the resource's own rules apply: source-derived outputs
 * recheck every connection, apps that run their own code admit guests for
 * `use`, an "Anyone with the link" workspace link admits guests read-only,
 * and anything else needs an authorized member.
 */
export async function recipientMayOpen(
	db: DbQueryClient,
	link: OsShareLinkRow,
	authorizeRecipient?: AuthorizeOsShareRecipient,
	identifyRecipient?: IdentifyOsShareRecipient,
	verifiedEmail?: string | null,
	canReadFile?: CanReadOsShareFile,
): Promise<boolean> {
	if (
		!(await linkAdmitsPerson(
			db,
			link,
			authorizeRecipient,
			identifyRecipient,
			verifiedEmail,
			canReadFile,
		))
	)
		return false;
	if (link.resourceType !== "output") {
		if (link.resourceType === "gadget" && link.role === "viewer")
			return Boolean(await guestReviewBatch(db, link));
		// The invite list is the boundary for an invited app or workspace link;
		// its people need no membership in the organization.
		if (link.access === "invited") return true;
		if (workspaceLinkAdmitsGuest(link)) return true;
		if (await linkAdmitsGuest(db, link)) return true;
	}
	if (link.resourceType === "output") {
		const output = await getOsOutput(db, {
			organizationId: link.organizationId,
			outputId: link.resourceId,
		});
		const revisionId =
			link.revisionMode === "pinned"
				? link.pinnedRevisionId
				: output?.currentRevisionId;
		const revision = revisionId
			? await readFullOutputRevision(db, {
					organizationId: link.organizationId,
					workspaceId: output?.workspaceId ?? undefined,
					revisionId,
				})
			: null;
		if (!revision?.accessEnvelope) return false;
		let rawEnvelope: unknown;
		try {
			rawEnvelope = JSON.parse(revision.accessEnvelope);
		} catch {
			return false;
		}
		const parsed = OsDerivedAccessEnvelopeSchema.safeParse(rawEnvelope);
		if (!parsed.success) return false;
		if (parsed.data.sources.length === 0) return true;
		return Boolean(
			authorizeRecipient &&
			(await authorizeRecipient(link, effectiveRole(link), parsed.data)),
		);
	}
	return Boolean(
		authorizeRecipient && (await authorizeRecipient(link, effectiveRole(link))),
	);
}

/** Whether the link works at all and its audience includes this person. */
async function linkAdmitsPerson(
	db: DbQueryClient,
	link: OsShareLinkRow,
	authorizeRecipient?: AuthorizeOsShareRecipient,
	identifyRecipient?: IdentifyOsShareRecipient,
	verifiedEmail?: string | null,
	canReadFile?: CanReadOsShareFile,
): Promise<boolean> {
	// A link minted before its workspace became private stops working; one
	// made on purpose for a single file or app there keeps opening.
	const workspaceId = await linkWorkspaceId(db, link);
	if (workspaceId) {
		const workspace = await getOsWorkspace(db, {
			organizationId: link.organizationId,
			workspaceId,
		});
		if (stoppedByPrivateWorkspace(link, workspace)) return false;
		if (link.resourceType === "selection" && workspace?.status !== "active")
			return false;
	}
	if (link.resourceType === "selection" && link.access !== "invited")
		return false;
	if (
		link.access === "organization" &&
		!(
			authorizeRecipient &&
			(await authorizeRecipient(link, effectiveRole(link)))
		)
	)
		return false;
	if (link.access === "invited") {
		if (verifiedEmail) {
			if (!(await isOsShareEmailInvited(db, link.id, verifiedEmail)))
				return false;
		} else {
			const identity = (await identifyRecipient?.()) ?? null;
			if (!(await hasInvitedShareAccess(db, link, identity, canReadFile)))
				return false;
		}
	}
	return true;
}

/**
 * What a member of the organization may do with one file that was shared with
 * them by name, without entering its workspace: the check that opens the link,
 * answered for the level next to their name. Links anyone can open and saved
 * versions only show the file.
 */
export async function sharedFileRole(
	db: DbQueryClient,
	person: { organizationId: string; outputId: string; userId: string },
): Promise<"comment" | "edit" | null> {
	const { organizationId, userId } = person;
	const email = await getOsShareMemberEmail(db, organizationId, { userId });
	if (!email) return null;
	const now = new Date().toISOString();
	for (const { link, inviteeRole } of await listOsShareFileRoles(db, {
		...person,
		email,
	}))
		if (
			isActive(link, now) &&
			link.revisionMode === "living" &&
			!link.policyMaxRole &&
			(await linkAdmitsPerson(db, link, undefined, async () => ({
				userId,
				email,
			})))
		)
			return inviteeRole;
	return null;
}
