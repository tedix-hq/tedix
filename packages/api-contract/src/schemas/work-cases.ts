import * as z from "zod";
import {
	WorkItemDispositionSchema,
	WorkItemOwnerTypeSchema,
} from "@tedix/api-contract/schemas/work-item-fields";

/** What an epic is for. `delivery` is a feature or other result due by a date. */
export const WorkCaseKindSchema = z.enum([
	"delivery",
	"investigation",
	"incident",
	"customer",
	"opportunity",
	"legal",
	"operations",
	"other",
]);

/** Case business stage. It never represents Work Item readiness or disposition. */
export const WorkCaseStageSchema = z.enum([
	"investigating",
	"planning",
	"executing",
	"monitoring",
	"closed",
]);

export const WorkFactoryOwnerTypeSchema = WorkItemOwnerTypeSchema.exclude([
	"team",
]);

/** Where the delivered result of an epic can be checked: a link or reference. */
export const WorkCaseProofSchema = z.string().trim().min(1).max(2_000);

export const WorkCaseSchema = z
	.object({
		id: z.uuid(),
		orgId: z.uuid(),
		projectId: z
			.uuid()
			.nullable()
			.describe(
				"Nullable when the case spans organization-scoped Work outside one project.",
			),
		objectiveId: z
			.uuid()
			.nullable()
			.describe(
				"Nullable when the case is not tied directly to a strategic objective.",
			),
		kind: WorkCaseKindSchema,
		title: z.string().min(1).max(500),
		description: z
			.string()
			.max(10_000)
			.nullable()
			.describe(
				"Nullable while an investigating case has no authored narrative.",
			),
		stage: WorkCaseStageSchema,
		accountableOwnerType: WorkFactoryOwnerTypeSchema,
		accountableOwnerId: z.string().min(1).max(300),
		openedAt: z.iso.datetime(),
		targetResolutionAt: z.iso
			.datetime()
			.nullable()
			.describe("Nullable when no target resolution date has been committed."),
		proofRef: WorkCaseProofSchema.nullable().describe(
			"Proof of delivery: a link or reference to the result. Null until proof is recorded.",
		),
		closedAt: z.iso
			.datetime()
			.nullable()
			.describe("Set only after the case enters the closed stage."),
		createdAt: z.iso.datetime(),
		updatedAt: z.iso
			.datetime()
			.nullable()
			.describe("Nullable until the case is changed after creation."),
		version: z.number().int().positive(),
	})
	.strict();
export type WorkCase = z.infer<typeof WorkCaseSchema>;

export const WorkCaseItemSchema = z
	.object({
		id: z.uuid(),
		orgId: z.uuid(),
		caseId: z.uuid(),
		workItemId: z.uuid(),
		rationale: z
			.string()
			.max(2_000)
			.nullable()
			.describe(
				"Nullable when the attachment needs no discovery or relevance explanation.",
			),
		discoveredAt: z.iso.datetime(),
	})
	.strict();

export const WorkCaseNoteSchema = z
	.object({
		id: z.uuid(),
		caseId: z.uuid(),
		authorType: z.enum(["user", "tedi", "system", "external_agent"]),
		authorId: z.string().nullable(),
		body: z.string().min(1).max(10_000),
		createdAt: z.iso.datetime(),
	})
	.strict();

export const WorkCaseDetailSchema = z
	.object({
		workCase: WorkCaseSchema,
		runCost: z
			.strictObject({
				totalUsd: z.number().nonnegative().nullable(),
				runs: z.int().nonnegative(),
				unreported: z.int().nonnegative(),
			})
			.describe(
				"Cost across all linked Work runs. The total is null if no run reported an estimate.",
			),
		timeline: z
			.array(
				z.strictObject({
					id: z.uuid(),
					title: z.string(),
					disposition: WorkItemDispositionSchema,
					startedAt: z.string().nullable(),
					endedAt: z.string().nullable(),
				}),
			)
			.optional(),
		notes: z
			.array(WorkCaseNoteSchema)
			.describe("Epic comments, oldest first; the newest 200 are kept."),
		items: z
			.object({
				data: z.array(WorkCaseItemSchema),
				nextCursor: z
					.uuid()
					.nullable()
					.describe(
						"Null when the case has no further attached Work Item page.",
					),
			})
			.strict(),
	})
	.strict();
