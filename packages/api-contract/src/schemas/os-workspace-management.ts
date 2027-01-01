import * as z from "zod";
import {
	descriptionSchema,
	listLimitSchema,
	nameSchema,
	workspaceIdInput,
} from "./os-workspace-procedure-schemas";
import {
	OsWorkspaceStatusSchema,
	OsWorkspaceVisibilitySchema,
	OS_WORKSPACE_ICON_CONTENT_TYPES,
	OS_WORKSPACE_ICON_MAX_BYTES,
} from "./os-workspaces";

export const WorkspaceListInputSchema = z.strictObject({
	status: OsWorkspaceStatusSchema.optional().describe("Omit for all statuses"),
	buildOnly: z
		.literal(true)
		.optional()
		.describe(
			"List only active workspaces where the caller has build access, including those shared with them.",
		),
	search: z
		.string()
		.trim()
		.max(200)
		.optional()
		.describe(
			"Case-insensitive name or description substring, before pagination",
		),
	limit: listLimitSchema,
	offset: z.coerce.number().int().min(0).default(0),
});

export const WorkspaceCreateInputSchema = z.object({
	name: nameSchema,
	description: descriptionSchema,
	visibility: OsWorkspaceVisibilitySchema.optional().describe(
		"private: only you (and your own tedis and agents) can see it; default org",
	),
});

export const WorkspaceSetIconInputSchema = workspaceIdInput.extend({
	contentType: z
		.enum(OS_WORKSPACE_ICON_CONTENT_TYPES)
		.describe("The image's type"),
	fileData: z
		.string()
		.min(1)
		.max(Math.ceil(OS_WORKSPACE_ICON_MAX_BYTES / 3) * 4)
		.describe("The image bytes, base64-encoded (at most 1 MB decoded)"),
});

export const WorkspaceUpdateInputSchema = z
	.object({
		workspaceId: z.string().uuid(),
		name: nameSchema
			.optional()
			.describe(
				"Updated operator-facing name; optional for description-only changes",
			),
		description: z
			.string()
			.max(2000)
			.nullable()
			.optional()
			.describe("Updated operator-facing summary; null clears it"),
		visibility: OsWorkspaceVisibilitySchema.optional().describe(
			"private makes the calling member the only owner; org shares it with every member again. Only the owner (or, for an org workspace, its creator) may change it",
		),
		ownerUserId: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Give the workspace to this member (their user id) as a private workspace; send with visibility private. Allowed for its current owner (or an org workspace's creator), and for an organization admin giving an org workspace to another active member. Afterwards only that member sees it",
			),
	})
	.refine(
		(input) =>
			input.name !== undefined ||
			input.description !== undefined ||
			input.visibility !== undefined ||
			input.ownerUserId !== undefined,
		{
			message:
				"Supply a workspace name, description, visibility or owner to update",
		},
	);
