import { OsCreatedByKindSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputStatusSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	OsShareAccessSchema,
	OsShareFileRoleSchema,
	OsShareLinkResourceTypeSchema,
	OsShareResourceTypeSchema,
	OsShareRevisionModeSchema,
	OsShareRoleSchema,
} from "@tedix/api-contract/schemas/os-share-links";
import * as z from "zod";
import { JsonValueSchema } from "./common";

/**
 * Why people without a Tedix account cannot open an app through a link.
 * `connection_grant`: it can reach a connected account through `slot`;
 * `unshared_output`: `slot` is not an Output without connected data;
 * `not_runtime_app`: it does not run its own code, so it renders through
 * Tedix skills and connected accounts and always needs sign-in.
 */
export const OsShareGuestRefusalSchema = z.object({
	slot: z.string().optional(),
	reason: z.enum(["connection_grant", "unshared_output", "not_runtime_app"]),
});
export type OsShareGuestRefusal = z.infer<typeof OsShareGuestRefusalSchema>;

export const OsShareOpenResultSchema = z.object({
	needsEmailCode: z.boolean().optional(),
	/** A public link with a password; send `password` with the next open. */
	needsPassword: z.boolean().optional(),
	wrongPassword: z.boolean().optional(),
	/** Only returned to the signed-in file creator with ordinary file access. */
	ownFile: OsOutputStatusSchema.optional(),
	/** The signed-in person is not invited, and someone can invite them. */
	mayAskForAccess: z.boolean().optional(),
	/** What a signed-in colleague may do with this one file besides reading. */
	fileRole: OsShareFileRoleSchema.optional(),
	/** The person may ask for more than `fileRole`. */
	mayAskForMore: z.boolean().optional(),
	needsSignIn: z
		.boolean()
		.describe(
			"True when the link needs a signed-in person and none was presented; sign in on this host, then reopen /s/<id>",
		),
	access: OsShareAccessSchema,
	organization: z
		.object({
			name: z.string(),
			logoUrl: z.string().nullable(),
			locale: z.string().nullable(),
			copy: z.record(z.string(), z.record(z.string(), z.string())),
		})
		.nullable(),
	/** Present only when the link opened. Same envelope as token redemption. */
	share: z
		.object({
			id: z.string().uuid(),
			publicId: z.string(),
			access: OsShareAccessSchema,
			resourceType: OsShareLinkResourceTypeSchema,
			role: OsShareRoleSchema,
			effectiveRole: OsShareRoleSchema,
			revisionMode: OsShareRevisionModeSchema,
			note: z.string().nullable(),
			expiresAt: z.string().nullable(),
			createdAt: z.string(),
			createdByKind: OsCreatedByKindSchema,
			/** Display name of the person or agent who made the link, when known. */
			sharedByName: z.string().nullable(),
			/** The readable suffix of the link's address, from the shared title. */
			slug: z.string(),
			policyReason: z.string().nullable(),
			policyRestrictedAt: z.string().nullable(),
		})
		.optional(),
	resource: JsonValueSchema.optional(),
	/**
	 * True when the caller's own session may manage this link (create, turn
	 * off or delete share links), so the page can offer them the Share dialog.
	 */
	canManage: z.boolean().optional(),
	/** Email-verified sessions last 7 days; other sessions last 12 hours. Keep in sessionStorage. */
	sessionToken: z.string().optional(),
});
export type OsShareOpenResult = z.infer<typeof OsShareOpenResultSchema>;

/**
 * `POST /os-shared/preview`: what a chat app or social site may show when
 * someone pastes `/s/<id>`. The OS Worker calls it for the document and
 * writes the answer into the page's Open Graph tags. Only a link a
 * signed-out stranger could open names its content; every other link, and
 * every unknown, revoked or refused id, gets the same generic answer, so the
 * preview never reveals more than opening the link would.
 */
export const OsSharePreviewSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("generic") }),
	z.object({
		kind: z.literal("content"),
		title: z.string(),
		description: z.string().nullable(),
		resourceType: OsShareResourceTypeSchema,
		organizationName: z.string(),
	}),
]);
export type OsSharePreview = z.infer<typeof OsSharePreviewSchema>;

/**
 * The uploaded file a shared document carries, read through the link's
 * session (`POST /os-shared/file`). `url` streams only that file, supports
 * HTTP Range, and rechecks the session and link on every read.
 */
export const OsSharedFileSchema = z.object({
	filename: z.string(),
	mimeType: z.string(),
	size: z.number().int().nonnegative(),
	url: z.string(),
});
export type OsSharedFile = z.infer<typeof OsSharedFileSchema>;
