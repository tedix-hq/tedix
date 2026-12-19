import * as z from "zod";
import { FactoryCardPendingRevisionSchema } from "./card-revisions";
import {
	OsOutputContentInputSchema,
	OsOutputRevisionSchema,
	OsOutputSchema,
} from "./os-output-content";
import { outputIdInput } from "./os-workspace-procedure-schemas";

export const outputHistoryInput = z.strictObject({
	outputId: z.uuid(),
	beforeRevision: z.coerce.number().int().positive().optional(),
	revision: z.coerce.number().int().positive().optional(),
	revisionId: z
		.uuid()
		.optional()
		.describe("Immutable revision cited in Work or a decision"),
});

export const outputHistoryResult = z.strictObject({
	revisions: z.array(
		OsOutputRevisionSchema.extend({
			content: OsOutputRevisionSchema.shape.content
				.optional()
				.describe(
					"Present for an exact revision request; history pages contain metadata only",
				),
			savedBy: z
				.strictObject({
					through: z.literal("share_link"),
					name: z.string().nullable(),
					email: z.string(),
				})
				.optional()
				.describe(
					"Present when someone invited by email saved this version through a share link: the email they confirmed and, when they are also a member of the organization, their name. Absent for every other version, and when the link has since been deleted.",
				),
			author: z
				.strictObject({
					name: z.string(),
					self: z.boolean(),
				})
				.optional()
				.describe(
					"Present when a signed-in person saved this version and is still known: their name, or their email when they have set no name, and whether they are the caller. Absent for versions an agent or an automation saved.",
				),
		}),
	),
	nextBeforeRevision: z.number().int().positive().nullable(),
	pending: z.array(FactoryCardPendingRevisionSchema),
});

export const reviseOutputInput = outputIdInput.extend({
	content: z.union([
		OsOutputContentInputSchema,
		z.string().max(200_000).describe("Document Markdown"),
	]),
	note: z.string().max(2_000).optional().describe("Revision note"),
	expectedRevisionId: z
		.string()
		.uuid()
		.optional()
		.describe("Last-read revision ID. A mismatch returns CONFLICT."),
	expectedWorkspaceId: z
		.uuid()
		.optional()
		.describe("Require this workspace while saving"),
	expectedRevision: z
		.number()
		.int()
		.positive()
		.optional()
		.describe("Revision number the caller last read"),
});

export const reviseOutputResult = z.object({
	status: z
		.enum(["saved", "unchanged"])
		.describe(
			"saved returns a new revision. unchanged returns the existing revision and saves no note.",
		),
	output: OsOutputSchema,
	revision: OsOutputRevisionSchema,
});
