/** Public redemption and session reads for governed Tedix OS share links. */

import {
	getOrganizationGuestProfile,
	getOrganizationProfile,
	type OrganizationGuestProfileRow,
} from "@tedix/db/queries/organizations";
import {
	OS_SHARE_PUBLIC_ID_PATTERN,
	type OsShareOpenResult,
	type OsSharePreview,
	type OsShareRole,
} from "@tedix/api-contract/contracts/os-shares";
import {
	type OsDerivedAccessEnvelope,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	appRuntimeGuestRefusal,
	type AppRuntimeGuestRefusal,
	type AppRuntimeGuestSlot,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import { osShareTitleSlug } from "@tedix/api-contract/utils/share-slug";
import {
	createOsShareSession,
	getOsShareCreatorName,
	getOsShareLinkById,
	getOsShareLinkByPublicId,
	getOsShareLinkByTokenHash,
	isOsShareLinkInvitee,
	isOsShareEmailInvited,
	touchOsShareSession,
} from "@tedix/db/queries/os-shares";
import {
	getOsGadget,
	getOsGadgetRevision,
	listOsGadgets,
} from "@tedix/db/queries/os-workspaces/gadgets";
import {
	getOsOutput,
	getOsOutputRevision as getOutputRevisionMetadata,
	listOsOutputs,
} from "../services/workspace-output-storage";
import {
	getOsOutputRevision,
	readStoredOutputRevision,
} from "../services/os-workspace-outputs";
import { parseOutputContentWithImages } from "../services/os-output-assets";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { approvedGuestSkillRead } from "../services/os-share-skill-read-grants";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";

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
export async function hashOsShareToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(token),
	);
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,128}$/;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ROLE_RANK: Record<OsShareRole, number> = {
	viewer: 0,
	use: 1,
	edit: 2,
	build: 3,
};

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

export function isActive(link: OsShareLinkRow, now: string): boolean {
	return (
		link.revokedAt === null &&
		link.disabledAt === null &&
		(link.expiresAt === null || link.expiresAt > now)
	);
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

/**
 * Whether the caller's own session may manage this link (its Share dialog is
 * offered only then). Optional: a plain guest never manages, so a missing
 * check reports `canManage: false`.
 */
export type ManageOsShareCheck = (link: OsShareLinkRow) => Promise<boolean>;

/**
 * True when a private workspace stops this link. A link to one file or app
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
	if (link.resourceType === "workspace") return link.resourceId;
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

type WorkspaceScope = { organizationId: string; workspaceId: string };

/** The current revision of an Output active in the workspace, with the sources it was made from; null sources means they cannot be verified. */
async function currentOutputSources(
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
			? getOutputRevisionMetadata
			: readBody || output.kind !== "sheet"
				? getOsOutputRevision
				: readStoredOutputRevision
	)(db, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		revisionId: output.currentRevisionId,
	});
	if (!revision || revision.outputId !== output.id) return null;
	let envelope: unknown = null;
	try {
		envelope = JSON.parse(revision.accessEnvelope ?? "null");
	} catch {}
	const parsed = OsDerivedAccessEnvelopeSchema.safeParse(envelope);
	return {
		output,
		revision,
		sources: parsed.success ? parsed.data.sources : null,
	};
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

function activeWorkspaceResources(db: DbQueryClient, scope: WorkspaceScope) {
	return listOsWorkspaceResources(db, {
		organizationId: scope.organizationId,
		workspaceId: scope.workspaceId,
		status: "active",
		limit: 200,
	});
}

/**
 * Why guests may not open this app, or null when they may. Every granted slot
 * must be bound to an Output in the workspace that carries no data from
 * connected accounts; see `appRuntimeGuestRefusal`.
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
	const bound = resources ?? (await activeWorkspaceResources(db, scope));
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
async function appRunsForGuests(
	db: DbQueryClient,
	scope: WorkspaceScope,
	manifest: unknown,
	resources: readonly OsWorkspaceResourceRow[],
): Promise<boolean> {
	const parsed = OsGadgetManifestSchema.safeParse(manifest);
	if (!parsed.success || !isAppRuntimeManifest(parsed.data)) return false;
	return !(await guestAppRefusal(
		db,
		scope,
		parsed.data.resourceGrants ?? [],
		resources,
	));
}

/**
 * The documents, sheets and slides of a workspace a link may show: active
 * Outputs that hold no data from connected accounts. `hiddenCount` counts the
 * rest, so the page and the Share dialog can say something is left out, and
 * `hiddenSources` lists what each of those was made from.
 */
async function workspaceShareableFiles(
	db: DbQueryClient,
	scope: WorkspaceScope,
) {
	const outputs = await listOsOutputs(
		db,
		{ workspaceId: scope.workspaceId, organizationId: scope.organizationId },
		{ userIds: [], workspaceIds: [scope.workspaceId] },
		{ status: "active", limit: 200 },
	);
	const checked = await Promise.all(
		outputs.map((output) => currentOutputSources(db, scope, output.id)),
	);
	const files = checked.flatMap((current) =>
		current?.sources?.length === 0
			? [
					{
						id: current.output.id,
						title: current.output.title,
						kind: current.output.kind,
						updatedAt: current.output.updatedAt,
					},
				]
			: [],
	);
	return {
		files,
		hiddenCount: outputs.length - files.length,
		hiddenSources: checked.flatMap((current) =>
			current?.sources?.length ? [current.sources] : [],
		),
	};
}

/** One connected account or item the workspace's files and apps draw on. */
export type WorkspaceConnectedSource = {
	id: string;
	name: string | null;
	providerId: string;
	personal: boolean;
	files: number;
	apps: number;
};

/**
 * What the Share dialog says before a workspace is shared. `guestLimits` is
 * what an "Anyone with the link" link leaves out: files holding data from
 * connected accounts, and apps that need a signed-in person to open.
 * `connectedData` is the connected data those files were made from and the
 * apps may reach, so the person sharing knows what is involved.
 */
export async function workspaceShareSummary(
	db: DbQueryClient,
	scope: WorkspaceScope,
): Promise<{
	guestLimits: { hiddenFiles: number; appsNeedingSignIn: number };
	connectedData: WorkspaceConnectedSource[];
}> {
	const [{ hiddenCount, hiddenSources }, gadgets, resources] =
		await Promise.all([
			workspaceShareableFiles(db, scope),
			listOsGadgets(db, scope.organizationId, {
				workspaceId: scope.workspaceId,
				status: "active",
				limit: 200,
			}),
			activeWorkspaceResources(db, scope),
		]);
	const connected = new Map<string, WorkspaceConnectedSource>();
	const count = (
		source: { id: string; providerId: string; personal: boolean },
		kind: "files" | "apps",
	) => {
		// Tedix's own files and skills are not a connected account.
		if (source.providerId === "tedix") return;
		const entry = connected.get(source.id) ?? {
			...source,
			name: resources.find((row) => row.id === source.id)?.name ?? null,
			files: 0,
			apps: 0,
		};
		entry[kind] += 1;
		connected.set(source.id, entry);
	};
	for (const sources of hiddenSources) {
		// A file counts once per source, however many times it read it.
		const once = new Map(
			sources.map((source) => [source.workspaceResourceId, source]),
		);
		for (const [id, source] of once)
			count(
				{
					id,
					providerId: source.providerId,
					personal: source.connectionScope === "user",
				},
				"files",
			);
	}
	const runs = await Promise.all(
		gadgets.map(async (gadget) => {
			const revision = gadget.currentRevisionId
				? await getOsGadgetRevision(db, {
						organizationId: scope.organizationId,
						revisionId: gadget.currentRevisionId,
					})
				: null;
			if (!revision) return false;
			const manifest = parseJson(revision.manifest);
			const parsed = OsGadgetManifestSchema.safeParse(manifest);
			const slots = new Set(
				parsed.success
					? (parsed.data.resourceGrants ?? []).map((grant) => grant.slot)
					: [],
			);
			for (const row of resources)
				if (row.slot && slots.has(row.slot))
					count(
						{
							id: row.id,
							providerId: row.providerId,
							personal: row.connectionScope === "user",
						},
						"apps",
					);
			return appRunsForGuests(db, scope, manifest, resources);
		}),
	);
	return {
		guestLimits: {
			hiddenFiles: hiddenCount,
			appsNeedingSignIn: runs.filter((runs) => !runs).length,
		},
		connectedData: [...connected.values()].sort((a, b) =>
			(a.name ?? a.providerId).localeCompare(b.name ?? b.providerId),
		),
	};
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * The recipient boundary, re-run on every read. The link's access mode comes
 * first: `organization` needs a member of the link's organization and
 * `invited` needs someone on the invite list; `anyone_with_link` keeps the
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
	}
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
			const identity = identifyRecipient ? await identifyRecipient() : null;
			if (!identity || !(await isOsShareLinkInvitee(db, { link, ...identity })))
				return false;
		}
	}
	if (link.resourceType !== "output") {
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
			? await getOsOutputRevision(db, {
					organizationId: link.organizationId,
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

function shareEnvelope(link: OsShareLinkRow) {
	return {
		id: link.id,
		// Every link has one after the backfill migration; the viewer uses it to
		// move an old `#token` link to its permanent `/s/<id>` address.
		publicId: link.publicId ?? "",
		access: link.access,
		resourceType: link.resourceType,
		role: link.role,
		effectiveRole: effectiveRole(link),
		revisionMode: link.revisionMode,
		note: link.note,
		expiresAt: link.expiresAt,
		createdAt: link.createdAt,
		createdByKind: link.createdByKind,
		policyReason: link.policyReason,
		policyRestrictedAt: link.policyRestrictedAt,
	};
}

function exposedManifest(manifest: string, role: OsShareRole) {
	const parsed = JSON.parse(manifest) as {
		entry?: unknown;
		capabilities?: unknown;
		skillSlug?: unknown;
		notes?: unknown;
		navigation?: { workspaceDefault?: unknown };
	};
	if (role === "build") return parsed;
	return {
		entry: typeof parsed.entry === "string" ? parsed.entry : "",
		...(parsed.navigation?.workspaceDefault === true
			? { navigation: { workspaceDefault: true } }
			: {}),
	};
}

async function readGadget(
	db: DbQueryClient,
	link: OsShareLinkRow,
	role: OsShareRole,
) {
	const gadget = await getOsGadget(db, {
		organizationId: link.organizationId,
		gadgetId: link.resourceId,
	});
	if (!gadget || gadget.status !== "active") return null;
	const revisionId =
		link.revisionMode === "pinned"
			? link.pinnedRevisionId
			: gadget.currentRevisionId;
	const revision = revisionId
		? await getOsGadgetRevision(db, {
				organizationId: link.organizationId,
				revisionId,
			})
		: null;
	if (!revision || revision.gadgetId !== gadget.id) return null;
	return {
		type: "gadget" as const,
		gadget: {
			id: gadget.id,
			workspaceId: gadget.workspaceId,
			name: gadget.name,
			description: gadget.description,
			createdByKind: gadget.createdByKind,
		},
		revision: {
			id: revision.id,
			revision: revision.revision,
			manifest: exposedManifest(revision.manifest, role),
			createdAt: revision.createdAt,
		},
		openPath:
			role === "build"
				? `/canvas?workspace=${encodeURIComponent(gadget.workspaceId)}`
				: null,
	};
}

type WorkspaceSnapshot = {
	workspace: unknown;
	gadgets: Array<{
		id: string;
		name: string;
		description: string | null;
		revision: null | {
			id: string;
			revision: number;
			manifest: Record<string, unknown>;
		};
	}>;
};

/**
 * A workspace as its link shows it: its apps, each saying whether it opens
 * for a visitor without an account, and, for a living link, the documents,
 * sheets and slides that hold no data from connected accounts. Connected
 * data sources are never listed. A pinned link froze its apps only.
 */
async function readWorkspace(
	db: DbQueryClient,
	link: OsShareLinkRow,
	role: OsShareRole,
) {
	const workspace = await getOsWorkspace(db, {
		organizationId: link.organizationId,
		workspaceId: link.resourceId,
	});
	if (!workspace || workspace.status !== "active") return null;
	const scope = {
		organizationId: link.organizationId,
		workspaceId: workspace.id,
	};
	let snapshot: WorkspaceSnapshot;
	if (link.revisionMode === "pinned") {
		if (!link.pinnedSnapshot) return null;
		snapshot = JSON.parse(link.pinnedSnapshot) as WorkspaceSnapshot;
	} else {
		const gadgets = await listOsGadgets(db, link.organizationId, {
			workspaceId: workspace.id,
			status: "active",
			limit: 200,
		});
		snapshot = {
			workspace: {
				id: workspace.id,
				name: workspace.name,
				description: workspace.description,
				sourceBlueprintId: workspace.sourceBlueprintId,
				sourceBlueprintRevisionNumber: workspace.sourceBlueprintRevisionNumber,
				createdByKind: workspace.createdByKind,
			},
			gadgets: await Promise.all(
				gadgets.map(async (gadget) => {
					const revision = gadget.currentRevisionId
						? await getOsGadgetRevision(db, {
								organizationId: link.organizationId,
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
									manifest: parseJson(revision.manifest) as Record<
										string,
										unknown
									>,
								}
							: null,
					};
				}),
			),
		};
	}
	const [resources, files] = await Promise.all([
		activeWorkspaceResources(db, scope),
		link.revisionMode === "pinned"
			? { files: [], hiddenCount: 0 }
			: workspaceShareableFiles(db, scope),
	]);
	const gadgets = await Promise.all(
		snapshot.gadgets.map(async (gadget) => ({
			...gadget,
			opensWithoutSignIn:
				role === "use" && gadget.revision
					? await appRunsForGuests(
							db,
							scope,
							gadget.revision.manifest,
							resources,
						)
					: false,
			revision: gadget.revision
				? {
						...gadget.revision,
						manifest: exposedManifest(
							JSON.stringify(gadget.revision.manifest),
							role,
						),
					}
				: null,
		})),
	);
	return {
		type: "workspace" as const,
		workspace: snapshot.workspace,
		gadgets,
		files: files.files,
		hiddenFileCount: files.hiddenCount,
		openPath:
			role === "build"
				? `/canvas?workspace=${encodeURIComponent(workspace.id)}`
				: null,
	};
}

/**
 * One document, sheet or slide deck from a living workspace link, by id:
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
		link.resourceType !== "workspace" ||
		link.revisionMode === "pinned"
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
	const shared = await shareableOutputRevision(
		db,
		{ organizationId: link.organizationId, workspaceId: workspace.id },
		outputId,
	);
	if (!shared) return notFound();
	return noStoreJson({
		output: {
			id: shared.output.id,
			title: shared.output.title,
			kind: shared.output.kind,
		},
		revision: {
			id: shared.revision.id,
			revision: shared.revision.revision,
			content: await parseOutputContentWithImages(shared.revision),
		},
	});
}

/**
 * `knownRevisionId` is the revision an open page already shows: when it is
 * still the one the link opens, its body (with every embedded image) is not
 * read and sent again; the answer says `unchanged` instead.
 */
async function readOutput(
	db: DbQueryClient,
	link: OsShareLinkRow,
	knownRevisionId?: string,
) {
	const output = await getOsOutput(db, {
		organizationId: link.organizationId,
		outputId: link.resourceId,
	});
	if (!output || output.status !== "active") return null;
	const revisionId =
		link.revisionMode === "pinned"
			? link.pinnedRevisionId
			: output.currentRevisionId;
	const revision = revisionId
		? await getOsOutputRevision(db, {
				organizationId: link.organizationId,
				revisionId,
			})
		: null;
	if (!revision || revision.outputId !== output.id) return null;
	return {
		type: "output" as const,
		output: {
			id: output.id,
			workspaceId: output.workspaceId,
			title: output.title,
			kind: output.kind,
			createdByKind: output.createdByKind,
		},
		revision: {
			id: revision.id,
			revision: revision.revision,
			...(knownRevisionId === revision.id
				? { unchanged: true as const }
				: { content: await parseOutputContentWithImages(revision) }),
			createdAt: revision.createdAt,
		},
		openPath: null,
	};
}

export async function readOsSharedResource(
	db: DbQueryClient,
	link: OsShareLinkRow,
	knownRevisionId?: string,
) {
	const role = effectiveRole(link);
	if (link.resourceType === "output")
		return readOutput(db, link, knownRevisionId);
	if (link.resourceType === "gadget") return readGadget(db, link, role);
	return readWorkspace(db, link, role);
}

/**
 * The organization's own wording for the guest bar: only `share_*` keys of its
 * published copy overrides leave the record, so a guest never reads the rest
 * of the visitor configuration.
 */
function guestCopyOverrides(
	translations: OrganizationGuestProfileRow["translations"],
): Record<string, Record<string, string>> {
	const copy: Record<string, Record<string, string>> = {};
	for (const [locale, entries] of Object.entries(translations ?? {})) {
		if (!entries || typeof entries !== "object") continue;
		for (const [key, value] of Object.entries(entries))
			if (key.startsWith("share_") && typeof value === "string")
				(copy[locale] ??= {})[key] = value;
	}
	return copy;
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
	if (resource.type === "output") return resource.output.title;
	if (resource.type === "gadget") return resource.gadget.name;
	return (resource.workspace as { name: string }).name;
}

type ShareResourceResult = Awaited<ReturnType<typeof readOsSharedResource>>;

async function sessionResponse(
	db: DbQueryClient,
	link: OsShareLinkRow,
	sessionToken?: string,
	mayManage?: ManageOsShareCheck,
	knownRevisionId?: string,
): Promise<Response> {
	const resource = await readOsSharedResource(db, link, knownRevisionId);
	if (!resource) return notFound();
	const body: OsShareOpenResult = {
		needsSignIn: false,
		access: link.access,
		organization: await guestOrganization(db, link.organizationId),
		share: {
			...shareEnvelope(link),
			sharedByName: await getOsShareCreatorName(db, link),
			slug: osShareTitleSlug(resourceTitle(resource)),
		},
		resource,
		canManage: mayManage ? await mayManage(link) : false,
		...(sessionToken ? { sessionToken } : {}),
	};
	return noStoreJson(body);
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
): Promise<Response> {
	if (link.access === "invited" && !verifiedEmail) {
		const email = (await identifyRecipient?.())?.email?.trim().toLowerCase();
		verifiedEmail =
			email && (await isOsShareEmailInvited(db, link.id, email)) ? email : null;
	}
	const sessionToken = generateOsShareToken();
	const linkExpiry = link.expiresAt
		? Date.parse(link.expiresAt)
		: Number.POSITIVE_INFINITY;
	const expiresAt = new Date(
		Math.min(
			Date.now() + (verifiedEmail ? 7 * 24 * 60 * 60 * 1000 : SESSION_TTL_MS),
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
	});
	if (!session) return notFound();
	const currentLink = await getOsShareLinkById(db, session.shareLinkId);
	if (!currentLink || !isActive(currentLink, now)) return notFound();
	if (
		!(await recipientMayOpen(
			db,
			currentLink,
			authorizeRecipient,
			identifyRecipient,
			verifiedEmail,
		))
	)
		return notFound();
	return sessionResponse(db, currentLink, sessionToken, mayManage);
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
 * come back to the same address. Invited links offer email verification when
 * the signed-in identity is not on the list, so a person can use another
 * invited email. Other refusals get the same 404 as an unknown link.
 */
export async function handleOsShareOpen(
	db: DbQueryClient,
	publicId: string,
	hostTenantId: string | null,
	authorizeRecipient?: AuthorizeOsShareRecipient,
	identifyRecipient?: IdentifyOsShareRecipient,
	mayManage?: ManageOsShareCheck,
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
	const identity =
		link.access !== "anyone_with_link" ? await identifyRecipient?.() : null;
	const needsEmailCode =
		link.access === "invited" &&
		(!identity || !(await isOsShareLinkInvitee(db, { link, ...identity })));
	if (link.access !== "anyone_with_link" && (!identity || needsEmailCode)) {
		const body: OsShareOpenResult = {
			needsSignIn: link.access !== "invited",
			...(link.access === "invited" ? { needsEmailCode: true } : {}),
			access: link.access,
			organization: await guestOrganization(db, link.organizationId),
		};
		return noStoreJson(body);
	}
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
		resource.type === "output"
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
		resourceType: link.resourceType,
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
	return sessionResponse(
		db,
		link,
		undefined,
		mayManage,
		knownRevisionId && knownRevisionId.length <= 100
			? knownRevisionId
			: undefined,
	);
}
