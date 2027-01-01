import { OsCreatedByKindSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputKindSchema } from "@tedix/api-contract/schemas/os-output-content";
import * as z from "zod";

/**
 * Tedix OS governed sharing: revocable capability links for outputs,
 * Gadgets, and workspaces. D1 `os_share_links` and `os_share_sessions` are
 * canonical. A link is a random 256-bit token returned exactly once at
 * creation; only its sha-256 hash persists, so the wire share shape never
 * carries the token or its hash.
 * Redemption exchanges the fragment-only link secret for a short-lived,
 * hash-only session and an atomic first resource read. Policy may narrow a
 * role but never widen it.
 */
export const OsShareResourceTypeSchema = z.enum([
	"output",
	"gadget",
	"workspace",
	"folder",
]);
export const OsShareLinkResourceTypeSchema = z.enum([
	...OsShareResourceTypeSchema.options,
	"selection",
]);

export const OsClientShareDraftSchema = z.strictObject({
	workspaceId: z.uuid(),
	title: z.string().trim().min(1).max(120),
	recipientEmail: z.email().max(254).trim().toLowerCase(),
	outputIds: z.array(z.uuid()).min(1).max(50),
});

export const OsClientShareFileSchema = z.object({
	id: z.uuid(),
	revisionId: z.uuid(),
	title: z.string(),
	kind: OsOutputKindSchema,
});

export const OsClientSharePlanSchema = OsClientShareDraftSchema.omit({
	workspaceId: true,
	outputIds: true,
}).extend({
	files: z.array(OsClientShareFileSchema).min(1).max(50),
});

export const OsClientShareReviewSchema = z.strictObject({
	id: z.uuid(),
	proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	plan: OsClientSharePlanSchema,
});

/**
 * Why a link to a folder may not be made this way, or null when it may. A
 * folder opens for people named on the link, to read its files.
 */
export function osShareFolderRefusal(link: {
	resourceType: string;
	access: string;
	role: string;
}): string | null {
	if (link.resourceType !== "folder") return null;
	if (link.access !== "invited")
		return "A folder can only be shared with people you invite";
	return link.role === "viewer" ? null : "Folder links are read-only";
}

/**
 * `viewer` reads files, or opens the approved review points on a dedicated
 * app review link. `use` opens an app, read-only on its files; `edit` also lets
 * people invited by email change those files; `build` opens the workspace.
 */
export const OsShareRoleSchema = z.enum(["viewer", "use", "edit", "build"]);

/**
 * Why a link may not carry the `edit` role, or null when it may. Editing is
 * for one app, and only for people the link names: a change to a file is
 * always made by someone whose email was checked.
 */
export function osShareEditRefusal(link: {
	resourceType: string;
	access: string;
	role: string;
}): string | null {
	if (link.role !== "edit") return null;
	if (link.resourceType !== "gadget")
		return "Only a link to one app can let people edit";
	if (link.access !== "invited")
		return 'Only people you invite by email can edit. Choose "Only people I invite" first.';
	return null;
}

export const OsShareRevisionModeSchema = z.enum(["living", "pinned"]);

/**
 * Who may open a link. `anyone_with_link` needs no account (today's guest
 * scope); `organization` needs a signed-in member of the link's organization;
 * `invited` accepts an email code or a signed-in person on the invite list
 * (a workspace link also admits its signed-in collaborators).
 */
export const OsShareAccessSchema = z.enum([
	"anyone_with_link",
	"organization",
	"invited",
]);

/**
 * The permanent id in a share URL (`/s/<id>`): 22 base62 characters, random
 * and unguessable, stable for the link's life. Links minted before permanent
 * ids were backfilled with 22 hex characters, which this pattern also admits.
 */
export const OS_SHARE_PUBLIC_ID_PATTERN = /^[A-Za-z0-9]{22}$/;

/** The password of a public file link. Only its salted hash is kept. */
export const OsSharePasswordSchema = z.string().min(6).max(128);

/** One share link, backed by `os_share_links`. Never carries token material. */
export const OsShareLinkSchema = z.object({
	id: z.string().uuid(),
	publicId: z
		.string()
		.regex(OS_SHARE_PUBLIC_ID_PATTERN)
		.describe("Permanent id in the share URL; never the secret token"),
	url: z
		.string()
		.url()
		.describe(
			"The bookmarkable link on the organization's own OS host: https://<org>.os.tedix.dev/s/<publicId>/<title-slug>; only the id resolves",
		),
	organizationId: z.string(),
	resourceType: OsShareLinkResourceTypeSchema,
	resourceId: z.string().uuid(),
	folderPath: z
		.string()
		.optional()
		.describe("The shared folder, for a folder link"),
	access: OsShareAccessSchema,
	role: OsShareRoleSchema,
	revisionMode: OsShareRevisionModeSchema,
	pinnedRevisionId: z
		.string()
		.uuid()
		.nullable()
		.describe(
			"Exact immutable revision for a pinned app/output link; null for living links and pinned Workspace snapshots",
		),
	note: z
		.string()
		.nullable()
		.describe("Optional owner-authored context shown to link recipients"),
	policyMaxRole: OsShareRoleSchema.nullable().describe(
		"Current policy ceiling; null means no policy restriction beyond the authored role",
	),
	policyReason: z
		.string()
		.nullable()
		.describe(
			"Auditable reason for the current policy ceiling, or null when unrestricted",
		),
	policyRestrictedAt: z
		.string()
		.nullable()
		.describe(
			"ISO timestamp of the current policy restriction, or null when unrestricted",
		),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	expiresAt: z
		.string()
		.nullable()
		.describe(
			"ISO-8601 expiry after which the link stops redeeming; null links never expire",
		),
	revokedAt: z
		.string()
		.nullable()
		.describe(
			"Set when the link was revoked; a revoked link never redeems again",
		),
	disabledAt: z
		.string()
		.nullable()
		.describe(
			"Set while the link is turned off: it stops redeeming but keeps its address, and turning it back on clears this and revives the same address",
		),
	hasPassword: z
		.boolean()
		.optional()
		.describe("True when a public link asks for a password before it opens"),
	stoppedByPrivateWorkspace: z
		.boolean()
		.optional()
		.describe(
			"True when the link does not open because its workspace was made private after the link was made. Turning the link back on lets it open again while the workspace stays private.",
		),
});

/**
 * A set of people a share link reaches, loses or gains. Invited people are
 * counted; the organization and "anyone with the link" are groups.
 */
export const OsShareAudienceSchema = z.object({
	people: z
		.number()
		.int()
		.nonnegative()
		.describe("Invited people, counted one by one"),
	organization: z
		.boolean()
		.describe("Everyone signed in to the link's organization"),
	anyoneWithLink: z
		.boolean()
		.describe("Anyone who has the address, without signing in"),
});
export type OsShareAudience = z.infer<typeof OsShareAudienceSchema>;

/** A change to a share link whose effect can be previewed before it is made. */
export const OsShareChangeSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("access"), access: OsShareAccessSchema }).strict(),
	z
		.object({ kind: z.literal("off") })
		.strict()
		.describe("Turn the link off, or delete it"),
	z
		.object({ kind: z.literal("on") })
		.strict()
		.describe("Turn the link back on"),
	z
		.object({
			kind: z.literal("removeInvitee"),
			inviteeId: z.string().uuid(),
		})
		.strict(),
]);

export type OsShareResourceType = z.infer<typeof OsShareResourceTypeSchema>;
export type OsShareRole = z.infer<typeof OsShareRoleSchema>;
export type OsShareRevisionMode = z.infer<typeof OsShareRevisionModeSchema>;
export type OsShareAccess = z.infer<typeof OsShareAccessSchema>;
export type OsShareLink = z.infer<typeof OsShareLinkSchema>;

/**
 * What a person invited to a file may do. Commenting and editing are for a
 * colleague signed in to the same organization; everyone else reads.
 */
export const OsShareFileRoleSchema = z.enum(["view", "comment", "edit"]);
export type OsShareFileRole = z.infer<typeof OsShareFileRoleSchema>;

/** One person on an `invited` link's list, by email or by Tedix user id. */
export const OsShareInviteeSchema = z.object({
	id: z.string().uuid(),
	shareLinkId: z.string().uuid(),
	email: z.string().nullable(),
	userId: z
		.string()
		.nullable()
		.describe("Tedix user id when the person already has an account"),
	name: z.string().nullable(),
	fileRole: OsShareFileRoleSchema.describe(
		"What the person may do with a shared file; view for apps",
	),
	addedByKind: OsCreatedByKindSchema,
	addedById: z.string(),
	addedAt: z.string(),
});
export type OsShareInvitee = z.infer<typeof OsShareInviteeSchema>;

/** One file or app shared with the reader by name. */
export const OsShareReceivedSchema = z.object({
	id: z.string(),
	resourceType: z.enum(["output", "gadget", "folder"]),
	resourceId: z.string(),
	title: z.string(),
	/** Set for a file. */
	outputKind: OsOutputKindSchema.nullable(),
	role: OsShareRoleSchema,
	/** The address on the organization's Tedix OS that opens it. */
	path: z.string().startsWith("/"),
	sharedByName: z.string().nullable(),
	sharedAt: z.string(),
	unread: z.boolean(),
});
export type OsShareReceived = z.infer<typeof OsShareReceivedSchema>;
