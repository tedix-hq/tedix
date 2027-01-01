import * as z from "zod";
import { BillingSettlementModeSchema } from "./billing-settlement-mode";
import {
	gatewayProviderOfRef,
	ProviderExecutionIdentitySchema,
} from "./provider-execution";
import { JsonValueSchema } from "./common";
import { OwnKeyFallbackSchema } from "./model-fallback";
import { RuntimeEntitlementSchema } from "./runtime-entitlement-grants";
import { formatEuroMicros } from "../utils/credit-pricing";

export const RuntimeEntitlementUsageSourceSchema = z.enum([
	"operator",
	"automation",
	"observer",
	"compaction",
	"kernel",
	"evaluation",
	"system",
	"gadget",
]);

/**
 * The member whose action started this inference: their sign-in subject
 * (Descope user id). Member credit caps and member usage totals key on it.
 * Absent when no person started the work (scheduled or autonomous runs);
 * then only the organization and tedi limits apply.
 */
export const ActingMemberSubjectSchema = z
	.string()
	.min(1)
	.max(300)
	.nullable()
	.optional()
	.describe(
		"Sign-in subject of the member who started this work; absent for scheduled or autonomous runs.",
	);

export const AuthorizeRuntimeInferenceInputSchema = z
	.strictObject({
		originToken: z.string().min(1).max(16_384),
		organizationId: z.string().min(1),
		tediId: z.string().min(1).nullable().optional(),
		userId: ActingMemberSubjectSchema,
		settlementMode: BillingSettlementModeSchema,
		source: RuntimeEntitlementUsageSourceSchema,
		execution: ProviderExecutionIdentitySchema,
		workItemId: z
			.string()
			.max(300)
			.nullable()
			.describe(
				"Null when the actual execution is not associated with a Work Item.",
			),
		estimatedInputTokens: z.number().int().min(0).max(10_000_000),
		estimatedOutputTokens: z.number().int().min(0).max(2_000_000),
		runId: z.string().max(300).nullable().optional(),
		traceId: z.string().max(300).nullable().optional(),
		idempotencyKey: z.string().min(8).max(300),
		metadata: z.record(z.string(), JsonValueSchema).optional(),
	})
	.refine(
		(r) =>
			r.execution.requestModel !== "cloudflare/auto" ||
			r.execution.autoRouting !== undefined,
		{ message: "New Auto inference requires routing evidence" },
	);
export type AuthorizeRuntimeInferenceInput = z.infer<
	typeof AuthorizeRuntimeInferenceInputSchema
>;

export const RuntimeEntitlementDenialCodeSchema = z.enum([
	"eu_provider_pool_required",
	"eu_provider_route_required",
	"eu_provider_credential_required",
	"residency_policy_unavailable",
	"entitlement_not_configured",
	"entitlement_inactive",
	"entitlement_period_inactive",
	"billing_not_configured",
	"subscription_inactive",
	"billing_period_inactive",
	"monthly_credit_limit_reached",
	"credits_set_aside",
	"tedi_monthly_credit_cap_reached",
	"member_monthly_credit_cap_reached",
	"pricing_unavailable",
	"model_tier_not_allowed",
	"work_budget_exhausted",
	"model_route_unavailable",
	"provider_key_unavailable",
	"provider_spend_limit_reached",
	"tedix_credits_off",
]);

export type RuntimeEntitlementDenialCode = z.infer<
	typeof RuntimeEntitlementDenialCodeSchema
>;

const RUNTIME_INFERENCE_DENIAL_REASONS: Record<
	RuntimeEntitlementDenialCode,
	string
> = {
	eu_provider_pool_required: "An approved regional provider pool is required.",
	eu_provider_route_required: "An approved regional model route is required.",
	eu_provider_credential_required:
		"A regional provider credential is required.",
	residency_policy_unavailable: "The data residency policy could not be read.",
	entitlement_not_configured:
		"This organization has no plan yet, so AI is paused.",
	entitlement_inactive:
		"This organization's plan is not active, so AI is paused.",
	entitlement_period_inactive:
		"This organization's trial or billing period has ended, so AI is paused.",
	billing_not_configured: "This organization has no plan yet, so AI is paused.",
	subscription_inactive:
		"This organization's subscription needs attention, so AI is paused.",
	billing_period_inactive:
		"This organization's trial or billing period has ended, so AI is paused.",
	monthly_credit_limit_reached:
		"There aren't enough Tedix credits left for this reply. On Settings > Providers, an organization owner can add the organization's own API key, or turn Tedix credits off so chat uses Claude Code on your own computer. They can also buy a credit pack in Billing.",
	credits_set_aside:
		"The credits left are set aside for replies in progress. Credits they don't use come back when they end. Try again shortly.",
	tedi_monthly_credit_cap_reached:
		"This tedi doesn't have enough credits left under its monthly credit cap. Ask an organization owner or admin to raise it in Billing > Limits > Monthly credit caps.",
	member_monthly_credit_cap_reached:
		"You don't have enough credits left under your monthly credit cap. Ask an organization owner or admin to raise it or grant extra credits in Billing > Limits > Monthly credit caps.",
	pricing_unavailable: "Model pricing is not available yet.",
	model_tier_not_allowed: "This model tier is not allowed by the current plan.",
	work_budget_exhausted:
		"This Work's credit budget is used up. An owner can raise the budget on the Work Item, its project, case or objective.",
	model_route_unavailable:
		"The organization's model route could not serve this request. An organization owner can review its model route settings.",
	provider_key_unavailable:
		"The organization's own provider key could not be used. An organization owner can test or replace it on Settings > Providers.",
	provider_spend_limit_reached:
		"The organization's own provider key reached its monthly spend limit. An organization owner can raise or remove the limit on Settings > Providers.",
	tedix_credits_off:
		"Tedix credits are off for this organization, so Tedix runs no AI for it. Chat answers through Claude Code signed in on your own computer; for anything else, an organization owner can add the organization's own API key on Settings > Providers, or switch Tedix credits back on there.",
};

/** Refusals that end only when the organization has a running plan again. */
const PLAN_STOP_CODES: ReadonlySet<RuntimeEntitlementDenialCode> = new Set([
	"entitlement_not_configured",
	"entitlement_inactive",
	"entitlement_period_inactive",
	"billing_not_configured",
	"subscription_inactive",
	"billing_period_inactive",
]);

export function isPlanStop(code: RuntimeEntitlementDenialCode): boolean {
	return PLAN_STOP_CODES.has(code);
}

/** Why AI was refused, in words for a person. */
export function runtimeInferenceDenialReason(
	code: RuntimeEntitlementDenialCode,
): string {
	return RUNTIME_INFERENCE_DENIAL_REASONS[code];
}

/** Open the matching group after the Limits tab and its lazy controls load. */
export function monthlyCreditCapPath(code: RuntimeEntitlementDenialCode) {
	if (code === "tedi_monthly_credit_cap_reached")
		return "/admin/billing?tab=limits#monthly-credit-caps-tedis";
	if (code === "member_monthly_credit_cap_reached")
		return "/admin/billing?tab=limits#monthly-credit-caps-members";
	return null;
}

/**
 * Shared by turn notices and the billing console; the code identifies the exact
 * gate. A detail about used-up credits already names the limit and what to do
 * about it, so it replaces the general advice.
 */
export function runtimeInferenceDenialMessage(
	code: RuntimeEntitlementDenialCode,
	detail = "",
): string {
	const reason =
		detail && code === "monthly_credit_limit_reached"
			? "There aren't enough Tedix credits left for this reply."
			: runtimeInferenceDenialReason(code);
	return `${reason} (${code})${detail ? ` ${detail}` : ""}`;
}

/**
 * The refusal in a message `runtimeInferenceDenialMessage` started: which gate
 * refused, and the words without its code. Null for any other text.
 */
export function readRuntimeInferenceDenial(message: string): {
	code: RuntimeEntitlementDenialCode;
	reason: string;
	detail: string;
} | null {
	const marker = /^(.+?) \(([a-z_]+)\)(?: (.+))?$/s.exec(message);
	const code = RuntimeEntitlementDenialCodeSchema.safeParse(marker?.[2]);
	if (!marker?.[1] || !code.success) return null;
	return { code: code.data, reason: marker[1], detail: marker[3] ?? "" };
}

/** What decides whether an organization's used-up credits come back. */
export interface CreditRenewalPlan {
	status?: string;
	/** The plan's monthly credits, or the operator override. */
	includedCredits?: number;
}

/** What a refusal for lack of credits can say about the organization's limit. */
export interface CreditLimitFacts extends CreditRenewalPlan {
	/** When the billing period ends and monthly limits start again. */
	periodEnd?: string | null;
	/** The monthly pay-as-you-go limit in EUR micros; null while it is off. */
	payAsYouGoLimitMicros?: number | null;
	/** Credits not used yet; absent when unknown. */
	leftCredits?: number;
}

/** "on January 1, 2027 (UTC)", or in words without a readable period end. */
function renewalDate(periodEnd: string | null | undefined): string {
	const ms = periodEnd ? Date.parse(periodEnd) : Number.NaN;
	return Number.isFinite(ms)
		? `on ${new Date(ms).toLocaleDateString("en-US", {
				timeZone: "UTC",
				year: "numeric",
				month: "long",
				day: "numeric",
			})} (UTC)`
		: "when the next billing period starts";
}

/**
 * When used-up monthly credits and caps come back: the billing period end,
 * e.g. "Credits and caps renew on January 1, 2027 (UTC)." Without a readable
 * period end it still says when, in words. Trial credits are given once, and
 * a plan without included credits has none to renew, so neither is promised.
 */
export function creditRenewalSentence(
	periodEnd: string | null | undefined,
	plan?: CreditRenewalPlan | null,
): string {
	const when = renewalDate(periodEnd);
	if (plan?.status === "trial")
		return `Trial credits do not renew.${when.startsWith("on ") ? ` The trial ends ${when}.` : ""}`;
	return plan?.includedCredits === 0
		? `The plan includes no monthly credits. Monthly limits start again ${when}.`
		: `Credits and caps renew ${when}.`;
}

const counted = (credits: number) =>
	`${credits.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${credits === 1 ? "credit" : "credits"}`;

/**
 * Why the organization's credits do not cover some work, what an owner can do
 * and when the limit starts again. With pay-as-you-go on, its monthly limit is
 * what was reached, so the text names that limit instead of offering to turn
 * pay-as-you-go on.
 */
export function creditLimitDetail(
	facts: CreditLimitFacts,
	options: {
		/** The fewest credits the refused work needed. */
		neededCredits?: number;
		/** The organization's own API key would pay for this work instead. */
		ownKeyPays?: boolean;
	} = {},
): string {
	const { leftCredits: left, payAsYouGoLimitMicros } = facts;
	const { neededCredits: needed } = options;
	const paid = facts.status === "active";
	const limit =
		!paid || payAsYouGoLimitMicros == null
			? null
			: `pay-as-you-go limit of ${formatEuroMicros(payAsYouGoLimitMicros)}`;
	const short =
		left !== undefined && left > 0
			? `Only ${counted(left)} ${left === 1 ? "is" : "are"} left${limit ? ` under the monthly ${limit}` : ""}${needed === undefined ? "" : `, and this needs at least ${needed.toLocaleString("en-US")}`}.`
			: left === 0 && needed !== undefined && !limit
				? `No credits are left, and this needs at least ${needed.toLocaleString("en-US")}.`
				: needed !== undefined
					? `This needs at least ${counted(needed)}.`
					: null;
	const reached = limit
		? (short ??
			`The monthly ${limit} is reached${left === undefined ? ", or too little of it is left" : ""}.`)
		: short;
	const billing = !paid
		? "buy a credit pack in Billing"
		: limit
			? "raise the limit or buy a credit pack in Billing"
			: "buy a credit pack or turn on pay-as-you-go in Billing";
	const next = `An organization owner can ${billing}.${
		options.ownKeyPays
			? " On Settings > Providers, they can add the organization's own API key, or turn Tedix credits off so chat uses Claude Code on your own computer."
			: ""
	}`;
	const renews = limit
		? `The ${facts.includedCredits ? "plan's credits and the " : ""}pay-as-you-go limit ${facts.includedCredits ? "start" : "starts"} again ${renewalDate(facts.periodEnd)}.`
		: facts.status === "active" && facts.includedCredits === 0
			? "The plan includes no monthly credits. Credit packs do not renew."
			: facts.status === "trial" ||
				  (paid && facts.includedCredits !== undefined)
				? creditRenewalSentence(facts.periodEnd, facts)
				: "";
	return [reached, next, renews].filter(Boolean).join(" ");
}

/** Denials that lift when the billing period renews. */
export function isMonthlyCreditDenial(code: string): boolean {
	return (
		code === "monthly_credit_limit_reached" ||
		code === "tedi_monthly_credit_cap_reached" ||
		code === "member_monthly_credit_cap_reached"
	);
}

/** What a chat reply refused by the monthly credits or a monthly cap adds. */
export function creditLimitMessage(
	code: string,
	facts: CreditLimitFacts,
	neededCredits?: number,
): string {
	return code === "monthly_credit_limit_reached"
		? creditLimitDetail(facts, { neededCredits, ownKeyPays: true })
		: `${neededCredits === undefined ? "" : `This needs at least ${counted(neededCredits)}. `}${creditRenewalSentence(facts.periodEnd, facts)}`;
}

/**
 * The server's extra sentence in a `Inference blocked by billing policy:
 * <code> — <detail>` error, such as the renewal date; "" when it has none.
 */
export function billingPolicyDenialDetail(errorMessage: string): string {
	return (
		errorMessage.match(
			/Inference blocked by billing policy: [a-z_]+ — ([^\n]+)/,
		)?.[1] ?? ""
	).trim();
}

/** The credit gate recorded by runtime settlement or a managed task summary. */
export function readCreditStop(message: string | null | undefined) {
	if (!message) return null;
	const marker =
		/(?:\bInference blocked by billing policy: (monthly_credit_limit_reached|credits_set_aside|tedi_monthly_credit_cap_reached|member_monthly_credit_cap_reached)\b(?: — )?|\((monthly_credit_limit_reached|credits_set_aside|tedi_monthly_credit_cap_reached|member_monthly_credit_cap_reached)\))/.exec(
			message,
		);
	const code = RuntimeEntitlementDenialCodeSchema.safeParse(
		marker?.[1] ?? marker?.[2],
	);
	return marker && code.success
		? {
				code: code.data,
				detail: message.slice(marker.index + marker[0].length).trim(),
			}
		: null;
}

/** Safe to show in shared task comments and chat without billing figures. */
export function taskCreditStopGuidance(code: RuntimeEntitlementDenialCode) {
	switch (code) {
		case "credits_set_aside":
			return "This task stopped because credits were set aside for other runs. Unused credits are released when those runs finish. Start again when enough credits are available.";
		case "member_monthly_credit_cap_reached":
			return "This task needs more credits than are left under the requesting member's monthly cap. Ask an organization owner or admin to raise the cap or grant extra credits in Billing > Limits.";
		case "tedi_monthly_credit_cap_reached":
			return "This task needs more credits than are left under the tedi's monthly cap. Ask an organization owner or admin to raise the cap in Billing > Limits.";
		default:
			return "The organization doesn't have enough Tedix credits left for this task. An organization owner can add credits in Billing. Retry after credits are available.";
	}
}

const microusdPerMillion = z
	.number()
	.int()
	.nonnegative()
	.max(Number.MAX_SAFE_INTEGER);

/**
 * The governed provider rate that priced this admission's identity and
 * estimated input band. Senders pass it to AI Gateway as `cf-aig-custom-cost`
 * so Gateway logs use it instead of Cloudflare's public price list.
 */
export const AdmittedProviderRateSchema = z.strictObject({
	rateVersionId: z.string().min(1),
	inputMicrousdPerMillion: microusdPerMillion,
	outputMicrousdPerMillion: microusdPerMillion,
	cacheReadMicrousdPerMillion: microusdPerMillion,
	cacheWriteMicrousdPerMillion: microusdPerMillion,
});
export type AdmittedProviderRate = z.infer<typeof AdmittedProviderRateSchema>;

const creditCount = z.number().int().nonnegative();

export const CreditShortfallSchema = z.object({
	leftCredits: creditCount,
	/** The fewest credits this call needs. */
	neededCredits: creditCount,
	/** The part of `neededCredits` that does not depend on the input's length. */
	outputCredits: creditCount,
});
export type CreditShortfall = z.infer<typeof CreditShortfallSchema>;

export const AuthorizeRuntimeInferenceResponseSchema = z
	.discriminatedUnion("allowed", [
		z.object({
			allowed: z.literal(true),
			settlementMode: BillingSettlementModeSchema,
			attributionVersion: z.literal(3),
			executionId: z.uuid(),
			sendBefore: z.iso.datetime(),
			/**
			 * Service-only transport material. Never record in attribution or
			 * execution receipts. With `providerKeyId` it is the organization's own
			 * key with that vendor (Anthropic, OpenAI or Azure OpenAI) or with its
			 * own AI gateway (a `tenant` execution).
			 */
			providerApiKey: z.string().optional(),
			providerExecution: ProviderExecutionIdentitySchema.optional(),
			/** Absent when no single governed rate resolves; never a guessed price. */
			providerRate: AdmittedProviderRateSchema.optional(),
			reservationId: z.string().nullable(),
			expiresAt: z.string().nullable(),
			estimatedCredits: z.number().int().nonnegative().nullable(),
			/**
			 * The most output tokens the held credits pay for, when they are fewer
			 * than the request could cost. The sender must lower its limit to this.
			 */
			maxOutputTokens: z.number().int().positive().optional(),
			/**
			 * An organization-key hop: 0 credits, no rate lookup, no wallet
			 * hold. The plan checks still ran. The call row records
			 * `tenant_paid` as its cost reason.
			 */
			tenantPaid: z.literal(true).optional(),
			/** The model-route policy revision this admission pinned. */
			modelRouteRevisionId: z.string().optional(),
			/**
			 * The organization's own API key provider (Settings > Providers) that
			 * pays this call. Its usage and monthly spend limit count against it.
			 */
			providerKeyId: z.string().min(1).max(80).optional(),
			/**
			 * The organization's own key could not run this call, so Tedix credits
			 * pay for it. The chat tells the person.
			 */
			ownKeyFallback: OwnKeyFallbackSchema.optional(),
			/**
			 * Service-only extra request headers of the organization's own gateway
			 * (OpenRouter `X-Title`); resolved from organization secrets, never
			 * recorded.
			 */
			providerHeaders: z.record(z.string(), z.string()).optional(),
			/** Service-only AWS credentials of that provider; never recorded. */
			providerAwsCredentials: z
				.strictObject({
					accessKeyId: z.string().min(16).max(128),
					secretAccessKey: z.string().min(16).max(256),
				})
				.optional(),
		}),
		z.object({
			allowed: z.literal(false),
			code: RuntimeEntitlementDenialCodeSchema,
			message: z.string().optional(),
			/**
			 * Set when a few credits are left, but fewer than this call needs.
			 * The sender can tell whether a shorter conversation would fit.
			 */
			shortfall: CreditShortfallSchema.optional(),
			entitlement: RuntimeEntitlementSchema.nullable(),
		}),
	])
	.superRefine((decision, ctx) => {
		if (!decision.allowed) return;
		const aws = Boolean(decision.providerAwsCredentials);
		const platformBedrock =
			decision.providerExecution?.provider === "aws-bedrock" &&
			!decision.tenantPaid &&
			!decision.providerKeyId &&
			!decision.providerApiKey &&
			!aws;
		if (decision.providerHeaders && !decision.providerApiKey)
			ctx.addIssue({
				code: "custom",
				message: "Gateway headers travel with the gateway key only",
			});
		if (
			(Boolean(decision.providerApiKey) || aws || platformBedrock) !==
				Boolean(decision.providerExecution) ||
			(decision.providerApiKey && aws) ||
			(decision.providerExecution &&
				!(
					aws || platformBedrock
						? ["aws-bedrock"]
						: decision.providerKeyId
							? [
									"azure-openai",
									"anthropic",
									"openai",
									"google-ai-studio",
									"tenant",
									"workers-ai",
								]
							: ["azure-openai", "tenant"]
				).includes(decision.providerExecution.provider))
		)
			ctx.addIssue({
				code: "custom",
				message:
					"A regional or tenant credential requires its exact supported provider execution identity",
			});
		if (
			(aws ||
				(decision.providerExecution &&
					(["anthropic", "openai", "google-ai-studio"].includes(
						decision.providerExecution.provider,
					) ||
						(decision.providerExecution.provider === "tenant" &&
							gatewayProviderOfRef(
								decision.providerExecution.requestModel,
							))))) &&
			!decision.providerKeyId
		)
			ctx.addIssue({
				code: "custom",
				message: "Provider credentials name the provider that pays the call",
			});
		if (
			decision.tenantPaid &&
			!decision.modelRouteRevisionId === !decision.providerKeyId
		)
			ctx.addIssue({
				code: "custom",
				message:
					"A tenant-paid admission records its model-route revision or its provider key",
			});
		const managed = decision.settlementMode === "managed";
		const financial =
			decision.reservationId !== null &&
			decision.reservationId.trim().length > 0 &&
			decision.expiresAt !== null &&
			Number.isFinite(Date.parse(decision.expiresAt)) &&
			decision.estimatedCredits !== null;
		const empty =
			decision.reservationId === null &&
			decision.expiresAt === null &&
			decision.estimatedCredits === null;
		// Tenant-paid hops hold no credits: the org's own key pays upstream.
		if (decision.tenantPaid ? !empty : managed ? !financial : !empty)
			ctx.addIssue({
				code: "custom",
				message: "Settlement mode and reservation evidence disagree",
			});
	});
export type AuthorizeRuntimeInferenceResponse = z.infer<
	typeof AuthorizeRuntimeInferenceResponseSchema
>;

/**
 * Admission for one workspace chat model call. The workspace object names the
 * turn and who acts in it; apps/api reserves credits through the same path as
 * the kernel and the tedi runtime, and the AI Gateway log of the call settles
 * the reservation on the actual cost.
 */
export const AuthorizeWorkspaceInferenceInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1).max(300),
	turnId: z.string().min(1).max(300),
	/** Set when the turn runs as a guest tedi; its tedi cap applies. */
	tediId: z.string().min(1).nullable().optional(),
	userId: ActingMemberSubjectSchema,
	execution: ProviderExecutionIdentitySchema,
	requireOwn: z.boolean().optional(),
	residencyModality: z.enum(["image", "text"]).optional(),
	estimatedInputTokens: z.number().int().min(0).max(10_000_000),
	estimatedOutputTokens: z.number().int().min(0).max(2_000_000),
	idempotencyKey: z.string().min(8).max(300),
});
export type AuthorizeWorkspaceInferenceInput = z.infer<
	typeof AuthorizeWorkspaceInferenceInputSchema
>;

/**
 * Usage of one call an organization's own Workers AI key paid. The call goes
 * to Cloudflare directly, so no gateway log prices it: the sending Worker
 * reports the tokens the response carried.
 */
export const RecordProviderKeyUsageInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	executionId: z.uuid(),
	inputTokens: z.number().int().nonnegative().max(100_000_000),
	outputTokens: z.number().int().nonnegative().max(100_000_000),
	cachedInputTokens: z.number().int().nonnegative().max(100_000_000).optional(),
	callDurationMs: z.number().int().nonnegative().optional(),
});
export type RecordProviderKeyUsageInput = z.infer<
	typeof RecordProviderKeyUsageInputSchema
>;

/**
 * Tokens of one ended call paid with Tedix credits, from its own reply. They
 * free the unused part of its hold; the provider's log still charges the call.
 */
export const ReportEndedCallInputSchema =
	RecordProviderKeyUsageInputSchema.omit({ callDurationMs: true }).extend({
		cacheWriteTokens: z
			.number()
			.int()
			.nonnegative()
			.max(100_000_000)
			.optional(),
	});
export type ReportEndedCallInput = z.infer<typeof ReportEndedCallInputSchema>;

/**
 * Whether a tedi turn no person started can still be paid before its facet
 * opens. At a monthly limit, only a selected own model can answer. Its tools
 * stay available; a step that needs credits is refused by its own admission.
 */
export const CheckTurnCreditsInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	tediId: z.string().min(1),
	modelRef: z.string().min(1).optional(),
});
export type CheckTurnCreditsInput = z.infer<typeof CheckTurnCreditsInputSchema>;

export const CheckTurnCreditsResponseSchema = z.discriminatedUnion("allowed", [
	z.object({
		allowed: z.literal(true),
		ownModelOnly: z.literal(true).optional(),
	}),
	z.object({
		allowed: z.literal(false),
		code: z.enum([
			"monthly_credit_limit_reached",
			"tedi_monthly_credit_cap_reached",
		]),
		message: z.string(),
	}),
]);
export type CheckTurnCreditsResponse = z.infer<
	typeof CheckTurnCreditsResponseSchema
>;

/** Return a reservation whose provider call was never sent or was refused. */
export const ReleaseInferenceReservationInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	reservationId: z.string().min(1).max(300),
	reason: z.enum([
		"provider_request_not_sent",
		"provider_request_failed",
		"admission_rejected",
	]),
});
export type ReleaseInferenceReservationInput = z.infer<
	typeof ReleaseInferenceReservationInputSchema
>;

const tokenCount = z.number().int().nonnegative().max(1e9).nullable();

/**
 * Token usage of one admitted call to the organization's own gateway, which
 * Tedix's AI Gateway never sees. The call counts against the gateway's spend
 * limit; it costs no credits. Recorded once per execution.
 */
export const RecordGatewayUsageInputSchema = z.strictObject({
	organizationId: z.string().min(1).max(200),
	executionId: z.uuid(),
	usage: z
		.strictObject({
			inputTokens: tokenCount,
			outputTokens: tokenCount,
			cacheReadTokens: tokenCount,
			cacheWriteTokens: tokenCount,
		})
		.nullable(),
	success: z.boolean(),
	occurredAt: z.iso.datetime(),
	callDurationMs: z.number().nonnegative().max(3_600_000),
});
export type RecordGatewayUsageInput = z.infer<
	typeof RecordGatewayUsageInputSchema
>;
export const RecordGatewayUsageResponseSchema = z.object({
	recorded: z.boolean(),
});
