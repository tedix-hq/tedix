import * as z from "zod";
import { JsonValueSchema } from "./common";

export const JsonRecordSchema = z.record(z.string(), JsonValueSchema);

export const WorkPrincipalTypeSchema = z.enum([
	"user",
	"tedi",
	"external_agent",
	"team",
	"system",
]);

/** Principals whose active authenticated credential may author Work writes. */
export const CredentialWorkActorTypeSchema = WorkPrincipalTypeSchema.exclude([
	"team",
	"system",
]);

/** Durable business disposition. Execution and review state live on attempts
 * and evidence, never on the Work Item specification. */
export const WorkItemDispositionSchema = z.enum([
	"proposed",
	"accepted",
	"completed",
	"cancelled",
]);
export type WorkItemDisposition = z.infer<typeof WorkItemDispositionSchema>;

/** Open, adapter-neutral classification used for routing and policy. */
export const WorkItemKindSchema = z.enum([
	"coding",
	"research",
	"document",
	"design",
	"browser",
	"operations",
	"communication",
	"outbound",
	"finance",
	"legal",
	"stewardship",
	"incident",
	"other",
]);
export type WorkItemKind = z.infer<typeof WorkItemKindSchema>;

export const WorkItemRiskLevelSchema = z.enum([
	"low",
	"medium",
	"high",
	"critical",
]);

export type WorkItemRiskLevel = z.infer<typeof WorkItemRiskLevelSchema>;

export const WorkItemOwnerTypeSchema = z.enum([
	"user",
	"tedi",
	"team",
	"system",
]);
export type WorkItemOwnerType = z.infer<typeof WorkItemOwnerTypeSchema>;
