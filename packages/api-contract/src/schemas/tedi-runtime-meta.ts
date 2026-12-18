/**
 * Runtime metadata lookups for tedis resolved by slug.
 */

import * as z from "zod";

// "agent" is the Agent runtime (Cloudflare Agents/Pi Durable). Workstation access is
// an additive lease, not a runtime kind.
export const RuntimeKindSchema = z.literal("agent");
export type RuntimeKind = z.infer<typeof RuntimeKindSchema>;

// Runtime-routing projection resolved by globally-unique slug. Used by the MCP
// aggregate edge (service-binding only) to hydrate tediId + runtime kind.
//
// The enum-ish fields are intentionally tolerant `string`s, NOT strict enums:
// `tedis.runtimeKind/runtimeState/status` are drizzle enum HINTS over plain
// SQLite text with no SQL CHECK constraint, so legacy/drifted values are
// physically possible. The MCP consumer applies its own tolerant equality/
// includes checks (`row.runtimeKind === "agent"`, `status ∈ {…}`); a single
// drifted row must never fail whole-response output validation, because that
// would 500 the endpoint → the consumer's transient-outage fail-safe → retired
// tedis silently re-advertised. This matches the old raw-D1-read tolerance.
export const TediRuntimeMetaSchema = z.object({
	slug: z.string(),
	id: z.string(),
	organizationId: z.string(),
	runtimeKind: z.string(),
	runtimeState: z.string(),
	status: z.string().nullable(),
});
export type TediRuntimeMeta = z.infer<typeof TediRuntimeMetaSchema>;

export const ListTediRuntimeMetaBySlugsInputSchema = z.strictObject({
	slugs: z.array(z.string().min(1)).min(1).max(200),
});
export type ListTediRuntimeMetaBySlugsInput = z.infer<
	typeof ListTediRuntimeMetaBySlugsInputSchema
>;

export const ListTediRuntimeMetaBySlugsResponseSchema = z.object({
	data: z.array(TediRuntimeMetaSchema),
});
export type ListTediRuntimeMetaBySlugsResponse = z.infer<
	typeof ListTediRuntimeMetaBySlugsResponseSchema
>;

// A tedi one caller may reach directly as a gateway namespace. The API applies
// the rule (organization tedi: any caller of the organization; personal tedi:
// its owner only), so the MCP edge never receives another person's tedi.
export const CallableTediMetaSchema = z.object({
	slug: z.string(),
	id: z.string(),
	organizationId: z.string(),
	scope: z.enum(["personal", "organization"]),
	runtimeKind: RuntimeKindSchema,
});
export type CallableTediMeta = z.infer<typeof CallableTediMetaSchema>;

export const ListCallableTedisBySlugsInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	slugs: z.array(z.string().min(1).max(64)).min(1).max(40),
	callerUserId: z
		.string()
		.min(1)
		.optional()
		.describe(
			"The signed-in person calling, when there is one. Omit for every other caller; personal tedis are then never returned.",
		),
});
export type ListCallableTedisBySlugsInput = z.infer<
	typeof ListCallableTedisBySlugsInputSchema
>;

export const ListCallableTedisBySlugsResponseSchema = z.object({
	data: z.array(CallableTediMetaSchema),
});
export type ListCallableTedisBySlugsResponse = z.infer<
	typeof ListCallableTedisBySlugsResponseSchema
>;
