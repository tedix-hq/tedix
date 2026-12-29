import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";

import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import { BillingSettlementModeSchema } from "../schemas/billing-settlement-mode";
import {
	RuntimeEntitlementSchema,
	RuntimeEntitlementStatusSchema,
} from "../schemas/runtime-entitlement-grants";
import {
	AuthorizeRuntimeInferenceInputSchema,
	AuthorizeRuntimeInferenceResponseSchema,
	CheckTurnCreditsInputSchema,
	CheckTurnCreditsResponseSchema,
	RecordGatewayUsageInputSchema,
	RecordGatewayUsageResponseSchema,
	RecordProviderKeyUsageInputSchema,
	ReportEndedCallInputSchema,
} from "../schemas/runtime-entitlements";
import { AiGatewayAdmissionPolicySchema } from "@tedix/api-contract/schemas/tedi-config";

export const RuntimeEntitlementSummarySchema = z.object({
	planKey: z
		.string()
		.min(1)
		.describe("Provider-neutral runtime profile key (e.g. `growth`)"),
	planName: z.string().min(1).describe("Human-readable plan profile name"),
	maxTedis: RuntimeEntitlementSchema.shape.limits.shape.maxTedis
		.optional()
		.describe("Maximum number of non-retired tedis on the effective plan"),
	status: RuntimeEntitlementStatusSchema,
	periodStart: z.string().describe("Effective period start (ISO timestamp)"),
	periodEnd: z.string().describe("Effective period end (ISO timestamp)"),
	active: z
		.boolean()
		.describe(
			"Whether the admission path currently admits runtime inference: a trial/active status whose effective period contains now",
		),
	settlementMode: BillingSettlementModeSchema.describe(
		"Deployment-level billing settlement mode the admission path enforces",
	),
	source: RuntimeEntitlementSchema.shape.source,
	version: z.number().int().positive(),
});
export type RuntimeEntitlementSummary = z.infer<
	typeof RuntimeEntitlementSummarySchema
>;

export const runtimeEntitlementsContract = oc
	.route({ tags: ["runtime-entitlements"], prefix: "/runtime-entitlements" })
	.errors(baseErrors)
	.router({
		checkModelEgress: oc
			.route({
				summary:
					"Check an auxiliary model route before sending organization data",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(
				z.strictObject({
					organizationId: z.string().min(1),
					operation: z.string().min(1).max(200),
				}),
			)
			.output(
				z.object({ allowed: z.boolean(), message: z.string().optional() }),
			),
		get: oc
			.route({
				method: "GET",
				path: "/summary",
				summary: "Get the organization's runtime entitlement summary",
				description:
					"Operator-facing read of the runtime admission state: plan, status, effective period, computed admission activity, settlement mode, and the organization-scope AI Gateway model policy. Nullable when no entitlement is configured.",
				mcp: {
					tool: "get_runtime_entitlement",
					kind: "read",
					scope: "mcp:observe.read",
				},
			})
			.input(z.object({}))
			.output(
				z.object({
					entitlement: RuntimeEntitlementSummarySchema.nullable().describe(
						"Null when the organization has no runtime entitlement configured — runtime inference is not admitted in that state",
					),
					modelPolicy: AiGatewayAdmissionPolicySchema.nullable().describe(
						"Organization-scope AI Gateway admission policy exactly as the admission path resolves it; null when unconfigured (all catalog model tiers admitted)",
					),
				}),
			),
		getEffective: oc
			.route({
				method: "GET",
				path: "/effective",
				summary: "Get the effective runtime entitlement",
				description:
					"Return the authenticated tenant's provider-neutral runtime profile, limits, grants, source, and effective period.",
				mcp: { scope: "mcp:observe.read" },
			})
			.input(z.object({}))
			.output(RuntimeEntitlementSchema),
		authorizeInference: oc
			.route({
				method: "POST",
				path: "/authorize-inference",

				summary: "Authorize runtime inference",
				description:
					"Service-authenticated runtime admission. Managed settlement creates a reservation; disabled and external settlement validate the entitlement without one.",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(AuthorizeRuntimeInferenceInputSchema)
			.output(AuthorizeRuntimeInferenceResponseSchema),
		checkTurnCredits: oc
			.route({
				method: "POST",
				path: "/check-turn-credits",

				summary: "Check a background tedi turn's credits before it starts",
				description:
					"Service-authenticated. Refuses only when the organization pays for AI with Tedix credits alone and its monthly credits, or the tedi's monthly cap, have none left. Reserves nothing; the paid call is still admitted on its own.",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(CheckTurnCreditsInputSchema)
			.output(CheckTurnCreditsResponseSchema),
		recordGatewayUsage: oc
			.route({
				method: "POST",
				path: "/record-gateway-usage",

				summary: "Record the usage of a call to an organization's own gateway",
				description:
					"Service-authenticated. Records the token usage of one admitted call to the organization's own AI gateway so it counts against that gateway's monthly spend limit. Costs no credits; recorded once per execution.",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(RecordGatewayUsageInputSchema)
			.output(RecordGatewayUsageResponseSchema),
		recordProviderKeyUsage: oc
			.route({
				method: "POST",
				path: "/record-provider-key-usage",

				summary: "Record usage of an organization's own Workers AI key",
				description:
					"Service-authenticated. Prices one admitted Workers AI call that ran on the organization's own Cloudflare key and writes its cost row, which counts against the provider's monthly spend limit. Idempotent per execution.",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(RecordProviderKeyUsageInputSchema)
			.output(z.object({ recorded: z.boolean() })),
		reportEndedCall: oc
			.route({
				method: "POST",
				path: "/report-ended-call",

				summary: "Free the credits an ended call did not use",
				description:
					"Service-authenticated. Shrinks the credit hold of one ended call to the cost of the tokens its reply reported. Charges nothing; the provider's log settles the hold. The first report per call counts.",
				mcp: { retired: true, audience: "service", hidden: true },
			})
			.input(ReportEndedCallInputSchema)
			.output(z.object({ reported: z.boolean() })),
	});
