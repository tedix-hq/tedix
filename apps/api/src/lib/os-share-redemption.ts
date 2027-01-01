/** Public redemption and session reads for governed Tedix OS share links. */

import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	getOrganizationGuestProfile,
	getOrganizationProfile,
} from "@tedix/db/queries/organizations/records";
import {
	OS_SHARE_PUBLIC_ID_PATTERN,
	type OsShareResourceType,
} from "@tedix/api-contract/schemas/os-share-links";
import type {
	OsShareOpenResult,
	OsSharePreview,
} from "@tedix/api-contract/schemas/os-share-open";
import { osShareTitleSlug } from "@tedix/api-contract/utils/share-slug";
import {
	createOsShareSession,
	getOsShareLinkById,
	getOsShareLinkByPublicId,
	getOsShareLinkByTokenHash,
} from "@tedix/db/queries/os-shares";
import {
	getOsShareCreatorName,
	getOsShareMemberEmail,
	isOsShareEmailInvited,
	touchOsShareSession,
} from "@tedix/db/queries/os-share-guests";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import { shareAccessDecider } from "./access-decider";
import { markShareLinkOpened } from "@tedix/db/queries/shares-received";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { readGrantedClientShareFile } from "./os-client-share";
import {
	type AuthorizeOsShareRecipient,
	type CanReadOsShareFile,
	effectiveRole,
	hasInvitedShareAccess,
	type IdentifyOsShareRecipient,
	isActive,
	publicShareSenderName,
	linkListsFilesIn,
	linkWorkspaceId,
	recipientMayOpen,
	sharedFileRole,
	shareableOutputRevision,
} from "./os-share-guest-access";
import {
	guestCopyOverrides,
	readOsSharedResource,
	readSharedOutputContent,
	shareEnvelope,
} from "./os-share-resource-read";
import {
	checkOsSharePassword,
	requiresSharePassword,
	type SharePasswordAttempt,
} from "./os-share-password";

/** Mint a 256-bit base64url secret. The plaintext is never persisted. */
export function generateOsShareToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

const PUBLIC_ID_ALPHABET =
	"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/**
 * Mint the permanent id in a share URL: 22 base62 characters, about 131 bits
 * of entropy. Rejection sampling keeps every character equally likely.
 */
export function generateOsSharePublicId(): string {
	let id = "";
	while (id.length < 22) {
		const bytes = crypto.getRandomValues(new Uint8Array(32));
		for (const byte of bytes) {
			// 248 = 4 * 62: anything above would skew the first six characters.
			if (byte >= 248 || id.length === 22) continue;
			id += PUBLIC_ID_ALPHABET[byte % 62];
		}
	}
	return id;
}

/** The bookmarkable link on the organization's own OS host. */
export function osShareUrl(
	env: { OS_URL?: string },
	organizationSlug: string,
	publicId: string,
	slug?: string,
): string {
	const launcher = new URL(env.OS_URL || "https://os.tedix.dev");
	const suffix = slug ? `/${encodeURIComponent(slug)}` : "";
	return `${launcher.protocol}//${organizationSlug}.${launcher.host}/s/${publicId}${suffix}`;
}

/** sha-256 hex of a plaintext link or session secret. */
export function hashOsShareToken(token: string): Promise<string> {
	return sha256Hex(token);
}

export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,128}$/;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function notFound(): Response {
	return new Response("Share link not found", {
		status: 404,
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}

/**
 * Share answers are never cached (revocation must bite on the next read) and
 * never indexed: a permanent URL is bookmarkable, not a web page.
 */
function noStoreJson(body: unknown): Response {
	return Response.json(body, {
		headers: {
			"Cache-Control": "private, no-store",
			"Referrer-Policy": "no-referrer",
			"X-Content-Type-Options": "nosniff",
			"X-Robots-Tag": "noindex",
		},
	});
}

/**
 * Whether the caller's own session may manage this link (its Share dialog is
 * offered only then). Optional: a plain guest never manages, so a missing
 * check reports `canManage: false`.
 */
export type ManageOsShareCheck = (link: OsShareLinkRow) => Promise<boolean>;

type ReadOsShareFileAccess = (link: OsShareLinkRow) => Promise<{
	status: NonNullable<OsShareOpenResult["ownFile"]>;
	isCreator: boolean;
} | null>;

function archivedOwnFile(link: OsShareLinkRow): Response {
	const body: OsShareOpenResult = {
		needsSignIn: false,
		ownFile: "archived",
		access: link.access,
		organization: null,
	};
	return noStoreJson(body);
}

/**
 * One document, sheet or slide deck from a living workspace or folder link, by id:
 * only one the workspace listing shows, i.e. active and holding no data from
 * connected accounts. Every refusal is the same 404 as an unknown link.
 */
export async function handleOsShareSessionOutput(
	db: DbQueryClient,
	sessionToken: string,
	outputId: string,
	authorizeRecipient?: AuthorizeOsShareRecipient,
	identifyRecipient?: IdentifyOsShareRecipient,
): Promise<Response> {
	if (!TOKEN_SHAPE.test(sessionToken) || !outputId || outputId.length > 100)
		return notFound();
	const now = new Date().toISOString();
	const session = await touchOsShareSession(
		db,
		await hashOsShareToken(sessionToken),
		now,
	);
	if (!session) return notFound();
	const link = await getOsShareLinkById(db, session.shareLinkId);
	if (
		!link ||
		!isActive(link, now) ||
		(link.resourceType !== "workspace" &&
			link.resourceType !== "folder" &&
			link.resourceType !== "selection")
	)
		return notFound();
	if (
		!(await recipientMayOpen(
			db,
			link,
			authorizeRecipient,
			identifyRecipient,
			session.verifiedEmail,
		))
	)
		return notFound();
	const workspace = await getOsWorkspace(db, {
		organizationId: link.organizationId,
		workspaceId: link.resourceId,
	});
	if (!workspace || workspace.status !== "active") return notFound();
	if (link.resourceType === "selection") {
		const shared = await readGrantedClientShareFile(db, link, outputId);
		if (!shared) return notFound();
		return noStoreJson({
			output: {
				id: shared.output.id,
				title: shared.title,
				kind: shared.output.kind,
			},
			revision: {
				id: shared.revision.id,
				revision: shared.revision.revision,
				content: await readSharedOutputContent(
					shared.revision,
					"anyone_with_link",
				),
			},
		});
	}
	const shared = await shareableOutputRevision(
		db,
		{ organizationId: link.organizationId, workspaceId: workspace.id },
		outputId,
	);
	if (!shared || !linkListsFilesIn(link, shared.output.folderPath))
		return notFound();
	return noStoreJson({
		output: {
			id: shared.output.id,
			title: shared.output.title,
			kind: shared.output.kind,
		},
		revision: {
			id: shared.revision.id,
			revision: shared.revision.revision,
			content: await readSharedOutputContent(shared.revision, link.access),
		},
	});
}

async function guestOrganization(db: DbQueryClient, organizationId: string) {
	const organization = await getOrganizationGuestProfile(db, organizationId);
	return organization
		? {
				name: organization.name,
				logoUrl: organization.logoUrl,
				locale: organization.locale,
				copy: guestCopyOverrides(organization.translations),
			}
		: null;
}

/** The title the readable address suffix and the page header are made from. */
function resourceTitle(resource: NonNullable<ShareResourceResult>): string {
	if (resource.type === "review") return resource.title;
	if (resource.type === "output") return resource.output.title;
	if (resource.type === "gadget") return resource.gadget.name;
	return (resource.workspace as { name: string }).name;
}

/** What a signed-in colleague may do with the file, and whether to offer asking for more. */
async function namedFileAccess(
	db: DbQueryClient,
	link: OsShareLinkRow,
	identifyRecipient?: IdentifyOsShareRecipient,
): Promise<Pick<OsShareOpenResult, "fileRole" | "mayAskForMore">> {
	if (
		link.access !== "invited" ||
		link.resourceType !== "output" ||
		link.revisionMode !== "living"
	)
		return {};
	const identity = await identifyRecipient?.();
	const { organizationId } = link;
	if (!identity || !(await getOsShareMemberEmail(db, organizationId, identity)))
		return {};
	const workspaceId = await linkWorkspaceId(db, link);
	const workspace = workspaceId
		? await getOsWorkspace(db, { organizationId, workspaceId })
		: null;
	const [fileRole, opensWorkspace] = await Promise.all([
		sharedFileRole(db, {
			organizationId,
			outputId: link.resourceId,
			userId: identity.userId,
		}),
		workspace?.visibility === "private"
			? loadWorkspaceAccess(db, workspace, identity.userId).then(
					({ role }) => role === "build",
				)
			: true,
	]);
	return {
		fileRole: fileRole ?? "view",
		mayAskForMore:
			fileRole !== "edit" &&
			!opensWorkspace &&
			(await shareAccessDecider(db, link)) !== null,
	};
}

type ShareResourceResult = Awaited<ReturnType<typeof readOsSharedResource>>;

async function sessionResponse(
	db: DbQueryClient,
	link: OsShareLinkRow,
	sessionToken?: string,
	mayManage?: ManageOsShareCheck,
	knownRevisionId?: string,
	identifyRecipient?: IdentifyOsShareRecipient,
	isOwnFile?: boolean,
): Promise<Response> {
	const [resource, fileAccess] = await Promise.all([
		readOsSharedResource(db, link, knownRevisionId),
		namedFileAccess(db, link, identifyRecipient),
	]);
	if (!resource) return notFound();
	const body: Omit<OsShareOpenResult, "resource"> = {
		needsSignIn: false,
		access: link.access,
		organization: await guestOrganization(db, link.organizationId),
		share: {
			...shareEnvelope(link),
			sharedByName:
				link.access === "anyone_with_link"
					? await publicShareSenderName(db, link)
					: await getOsShareCreatorName(db, link),
			// An address that may stop working, or that a password guards,
			// never carries the shared title.
			slug:
				link.expiresAt || requiresSharePassword(link)
					? ""
					: osShareTitleSlug(resourceTitle(resource)),
		},
		canManage: mayManage ? await mayManage(link) : false,
		...(isOwnFile ? { ownFile: "active" } : {}),
		...fileAccess,
		...(sessionToken ? { sessionToken } : {}),
	};
	return noStoreJson({ ...body, resource });
}

/**
 * Mint a session for a link that just passed the recipient boundary, then
 * recheck the boundary against the row the conditional insert bound to, so a
 * concurrent revocation, policy change or resource change cannot keep a
 * session alive on stale approval.
 */
export async function openOsShareSession(
	db: DbQueryClient,
	link: OsShareLinkRow,
	now: string,
	authorizeRecipient?: AuthorizeOsShareRecipient,
	identifyRecipient?: IdentifyOsShareRecipient,
	mayManage?: ManageOsShareCheck,
	verifiedEmail?: string | null,
	canReadFile?: CanReadOsShareFile,
	isOwnFile?: boolean,
	preview?: boolean,
): Promise<Response> {
	if (link.access === "invited" && !verifiedEmail) {
		const email = (await identifyRecipient?.())?.email?.trim().toLowerCase();
		verifiedEmail =
			email && (await isOsShareEmailInvited(db, link.id, email)) ? email : null;
	}
	if (link.access === "organization") {
		const identity = await identifyRecipient?.();
		verifiedEmail =
			identity &&
			(await getOsShareMemberEmail(db, link.organizationId, identity));
	}
	const sessionToken = generateOsShareToken();
	const linkExpiry = link.expiresAt
		? Date.parse(link.expiresAt)
		: Number.POSITIVE_INFINITY;
	const expiresAt = new Date(
		Math.min(
			Date.now() +
				(link.access === "invited" && verifiedEmail
					? 7 * 24 * 60 * 60 * 1000
					: SESSION_TTL_MS),
			linkExpiry,
		),
	).toISOString();
	const session = await createOsShareSession(db, {
		id: crypto.randomUUID(),
		sessionTokenHash: await hashOsShareToken(sessionToken),
		verifiedEmail,
		createdAt: now,
		lastSeenAt: now,
		expiresAt,
		linkId: link.id,
		expectedEffectiveRole: effectiveRole(link),
		now,
		// Only someone who manages the link can keep an open out of its count.
		preview: preview === true && (await mayManage?.(link)) === true,
	});
	if (!session) return notFound();
	const currentLink = await getOsShareLinkById(db, session.shareLinkId);
	if (!currentLink || !isActive(currentLink, now)) return notFound();
	// A password added while this session was being made still applies.
	if (currentLink.passwordHash !== link.passwordHash) return notFound();
	if (
		!(await recipientMayOpen(
			db,
			currentLink,
			authorizeRecipient,
			identifyRecipient,
			verifiedEmail,
			canReadFile,
		))
	)
		return notFound();
	if (link.access === "invited") {
		const identity = await identifyRecipient?.();
		await markShareLinkOpened(db, link, {
			userId: identity?.userId ?? null,
			email: verifiedEmail ?? null,
		});
	}
	return sessionResponse(
		db,
		currentLink,
		sessionToken,
		mayManage,
		undefined,
		identifyRecipient,
		isOwnFile,
	);
}

/** Exchange a reusable link secret for a short-lived, independently revocable session. */
export async function handleOsShareRedemption(
	db: DbQueryClient,
	token: string,
	authorizeRecipient?: AuthorizeOsShareRecipient,
	identifyRecipient?: IdentifyOsShareRecipient,
	mayManage?: ManageOsShareCheck,
): Promise<Response> {
	if (!TOKEN_SHAPE.test(token)) return notFound();
	const now = new Date().toISOString();
	const link = await getOsShareLinkByTokenHash(
		db,
		await hashOsShareToken(token),
	);
	if (!link || !isActive(link, now)) return notFound();
	// A password is asked for at `/s/<id>` only; the link secret does not skip it.
	if (requiresSharePassword(link)) return notFound();
	if (
		!(await recipientMayOpen(db, link, authorizeRecipient, identifyRecipient))
	)
		return notFound();
	return openOsShareSession(
		db,
		link,
		now,
		authorizeRecipient,
		identifyRecipient,
		mayManage,
	);
}

/**
 * Open a link by its permanent id, the request behind `/s/<id>`. A link
 * answers only on its own organization's host: `hostTenantId` is what the
 * OS Worker asserted for the hostname (the organization's Descope tenant id,
 * or its organization id for OIDC tenants), and it must name the link's
 * organization. A link that needs a signed-in person answers `needsSignIn`
 * when the request carries no identity, so the page can start sign-in and
 * come back to the same address. Invited links also admit signed-in readers
 * who can already open the file in Tedix. Other visitors can verify an invited
 * email. Other refusals get the same 404 as an unknown link.
 */
export async function handleOsShareOpen(
	db: DbQueryClient,
	publicId: string,
	hostTenantId: string | null,
	authorizeRecipient?: AuthorizeOsShareRecipient,
	identifyRecipient?: IdentifyOsShareRecipient,
	mayManage?: ManageOsShareCheck,
	readFileAccess?: ReadOsShareFileAccess,
	preview?: boolean,
	passwordAttempt?: SharePasswordAttempt,
): Promise<Response> {
	if (!hostTenantId || !OS_SHARE_PUBLIC_ID_PATTERN.test(publicId))
		return notFound();
	const now = new Date().toISOString();
	const link = await getOsShareLinkByPublicId(db, publicId);
	if (!link || !isActive(link, now)) return notFound();
	const organization = await getOrganizationProfile(db, link.organizationId);
	if (
		!organization ||
		(hostTenantId !== organization.descopeTenantId &&
			hostTenantId !== organization.id)
	)
		return notFound();
	const file =
		link.resourceType === "output" ? await readFileAccess?.(link) : null;
	if (file?.isCreator && file.status === "archived")
		return archivedOwnFile(link);
	const identity =
		link.access !== "anyone_with_link" ? await identifyRecipient?.() : null;
	const canReadFile = async () => file?.status === "active";
	const needsEmailCode =
		link.access === "invited" &&
		!(await hasInvitedShareAccess(db, link, identity ?? null, canReadFile));
	if (link.access !== "anyone_with_link" && (!identity || needsEmailCode)) {
		const body: OsShareOpenResult = {
			needsSignIn: link.access !== "invited",
			...(link.access === "invited" ? { needsEmailCode: true } : {}),
			...(identity &&
			(await getOsShareMemberEmail(db, link.organizationId, identity)) &&
			(await shareAccessDecider(db, link))
				? { mayAskForAccess: true }
				: {}),
			access: link.access,
			organization: await guestOrganization(db, link.organizationId),
		};
		return noStoreJson(body);
	}
	if (
		!(await recipientMayOpen(
			db,
			link,
			authorizeRecipient,
			identifyRecipient,
			undefined,
			canReadFile,
		))
	)
		return notFound();
	if (requiresSharePassword(link)) {
		const checked = passwordAttempt?.password
			? await checkOsSharePassword(db, link, passwordAttempt)
			: "missing";
		if (checked === "limited")
			return new Response("Too many tries", {
				status: 429,
				headers: { "Cache-Control": "private, no-store" },
			});
		if (checked !== "ok") {
			const body: OsShareOpenResult = {
				needsSignIn: false,
				needsPassword: true,
				...(checked === "wrong" ? { wrongPassword: true } : {}),
				access: link.access,
				organization: await guestOrganization(db, link.organizationId),
			};
			return noStoreJson(body);
		}
	}
	return openOsShareSession(
		db,
		link,
		now,
		authorizeRecipient,
		identifyRecipient,
		mayManage,
		undefined,
		async (currentLink) =>
			(await readFileAccess?.(currentLink))?.status === "active",
		file?.isCreator,
		preview,
	);
}

const GENERIC_PREVIEW: OsSharePreview = { kind: "generic" };

/**
 * The link preview behind `/s/<id>`: its title, a short description and the
 * organization's name, only when a signed-out stranger could open the link
 * on this host anyway. Organization and invited links, protected files and
 * anything that would need an account get the generic answer, as do
 * unknown, revoked and expired ids, so a preview never tells more than the
 * link itself. It mints no session and runs no recipient check.
 */
export async function handleOsSharePreview(
	db: DbQueryClient,
	publicId: string,
	hostTenantId: string | null,
): Promise<Response> {
	if (!hostTenantId || !OS_SHARE_PUBLIC_ID_PATTERN.test(publicId))
		return noStoreJson(GENERIC_PREVIEW);
	const link = await getOsShareLinkByPublicId(db, publicId);
	if (
		!link ||
		link.access !== "anyone_with_link" ||
		requiresSharePassword(link) ||
		!isActive(link, new Date().toISOString())
	)
		return noStoreJson(GENERIC_PREVIEW);
	const organization = await getOrganizationProfile(db, link.organizationId);
	if (
		!organization ||
		(hostTenantId !== organization.descopeTenantId &&
			hostTenantId !== organization.id) ||
		!(await recipientMayOpen(db, link))
	)
		return noStoreJson(GENERIC_PREVIEW);
	const resource = await readOsSharedResource(db, link);
	if (!resource) return noStoreJson(GENERIC_PREVIEW);
	const named =
		resource.type === "review"
			? { title: resource.title, description: null }
			: resource.type === "output"
				? { title: resource.output.title, description: null }
				: resource.type === "gadget"
					? {
							title: resource.gadget.name,
							description: resource.gadget.description,
						}
					: workspaceNaming(resource.workspace);
	if (!named.title.trim()) return noStoreJson(GENERIC_PREVIEW);
	const preview: OsSharePreview = {
		kind: "content",
		title: named.title,
		description: named.description,
		resourceType: link.resourceType as OsShareResourceType,
		organizationName: organization.name,
	};
	return noStoreJson(preview);
}

function workspaceNaming(workspace: unknown): {
	title: string;
	description: string | null;
} {
	const value = (workspace ?? {}) as { name?: unknown; description?: unknown };
	return {
		title: typeof value.name === "string" ? value.name : "",
		description:
			typeof value.description === "string" ? value.description : null,
	};
}

/** Read a redeemed session; revocation and policy narrowing apply immediately. */
export async function handleOsShareSessionRead(
	db: DbQueryClient,
	sessionToken: string,
	authorizeRecipient?: AuthorizeOsShareRecipient,
	identifyRecipient?: IdentifyOsShareRecipient,
	mayManage?: ManageOsShareCheck,
	knownRevisionId?: string,
	readFileAccess?: ReadOsShareFileAccess,
): Promise<Response> {
	if (!TOKEN_SHAPE.test(sessionToken)) return notFound();
	const now = new Date().toISOString();
	const session = await touchOsShareSession(
		db,
		await hashOsShareToken(sessionToken),
		now,
	);
	if (!session) return notFound();
	const link = await getOsShareLinkById(db, session.shareLinkId);
	if (!link || !isActive(link, now)) return notFound();
	const file =
		link.resourceType === "output" ? await readFileAccess?.(link) : null;
	if (file?.isCreator && file.status === "archived")
		return archivedOwnFile(link);
	if (
		!(await recipientMayOpen(
			db,
			link,
			authorizeRecipient,
			identifyRecipient,
			session.verifiedEmail,
			async () => file?.status === "active",
		))
	)
		return notFound();
	return sessionResponse(
		db,
		link,
		undefined,
		mayManage,
		knownRevisionId && knownRevisionId.length <= 100
			? knownRevisionId
			: undefined,
		identifyRecipient,
		file?.isCreator,
	);
}
