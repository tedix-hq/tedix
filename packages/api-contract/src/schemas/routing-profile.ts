import * as z from "zod";
import { RoutingImportanceSchema, RoutingModeSchema } from "./routing-mode";

export const RoutingProfileScopeSchema = z.enum([
	"organization",
	"project",
	"owner",
]);
export type RoutingProfileScope = z.infer<typeof RoutingProfileScopeSchema>;

export const RoutingPrioritySchema = z.enum([
	"low",
	"normal",
	"high",
	"urgent",
]);
export const RoutingRiskSchema = z.enum(["low", "medium", "high", "critical"]);

const bar = z.number().min(0).max(1);
const dollars = z.number().min(0).max(100_000);
const bars = z.record(RoutingImportanceSchema, bar);

export const RoutingProfileSchema = z.strictObject({
	successBars: z.record(RoutingModeSchema, bars),
	successValuesUsd: z.record(RoutingImportanceSchema, dollars),
	modeFactors: z.record(RoutingModeSchema, z.number().min(0).max(100)),
	priorityImportance: z.record(RoutingPrioritySchema, RoutingImportanceSchema),
	riskImportance: z.record(RoutingRiskSchema, RoutingImportanceSchema),
	ownerQuestionUsd: dollars,
});
export type RoutingProfile = z.infer<typeof RoutingProfileSchema>;

export const RoutingProfilePatchSchema = z.strictObject({
	successBars: z
		.partialRecord(
			RoutingModeSchema,
			z.partialRecord(RoutingImportanceSchema, bar),
		)
		.optional(),
	successValuesUsd: z
		.partialRecord(RoutingImportanceSchema, dollars)
		.optional(),
	modeFactors: z
		.partialRecord(RoutingModeSchema, z.number().min(0).max(100))
		.optional(),
	priorityImportance: z
		.partialRecord(RoutingPrioritySchema, RoutingImportanceSchema)
		.optional(),
	riskImportance: z
		.partialRecord(RoutingRiskSchema, RoutingImportanceSchema)
		.optional(),
	ownerQuestionUsd: dollars.optional(),
});
export type RoutingProfilePatch = z.infer<typeof RoutingProfilePatchSchema>;

const scopeId = z.string().trim().min(1).max(128);
export const RoutingProfileTargetSchema = z.discriminatedUnion("scope", [
	z.strictObject({ scope: z.literal("organization") }),
	z.strictObject({ scope: z.enum(["project", "owner"]), scopeId }),
]);
export type RoutingProfileTarget = z.infer<typeof RoutingProfileTargetSchema>;

export const SetRoutingProfileInputSchema = z.discriminatedUnion("scope", [
	z.strictObject({
		scope: z.literal("organization"),
		patch: RoutingProfilePatchSchema.nullable(),
	}),
	z.strictObject({
		scope: z.enum(["project", "owner"]),
		scopeId,
		patch: RoutingProfilePatchSchema.nullable(),
	}),
]);
export type SetRoutingProfileInput = z.infer<
	typeof SetRoutingProfileInputSchema
>;

export const RoutingProfileFeedbackSchema = z.object({
	id: z.string(),
	scope: RoutingProfileScopeSchema,
	scopeId: z.string(),
	workItemId: z.string(),
	reason: z.string(),
	barPoints: z.number(),
	successValuePercent: z.number(),
	createdAt: z.string(),
});
export const RoutingProfileStateSchema = z.object({
	canEdit: z.boolean(),
	inherited: RoutingProfileSchema,
	effective: RoutingProfileSchema,
	patch: RoutingProfilePatchSchema.nullable(),
	feedback: z.array(RoutingProfileFeedbackSchema),
});
export type RoutingProfileState = z.infer<typeof RoutingProfileStateSchema>;
