/**
 * MCP Payments Router
 *
 * Read-only x402/MCP payment ledger surface for dashboards and MCP tools.
 */

import { implement } from "@orpc/server";
import { mcpPaymentsContract } from "@tedix/api-contract/contracts/mcp-payments";
import {
	listMcpPaymentAccounts,
	listMcpPaymentReservations,
	upsertMcpPaymentAccount,
} from "@tedix/db/queries/mcp-payments";
import {
	getMcpPaymentReceiptById,
	getMcpPaymentSpendSummary,
	listMcpPaymentEvents,
	listMcpPaymentEventsByRequirementForOrg,
} from "@tedix/db/queries/mcp-payments-events";
import {
	disableMcpPaymentPolicy,
	getEffectiveMcpPaymentPolicy,
	getMcpPaymentPolicyById,
	listMcpPaymentPolicies,
	upsertMcpPaymentPolicy,
} from "@tedix/db/queries/mcp-payments-policies";
import { listScheduledWorkflowUsageBySkill } from "@tedix/db/queries/skill-runs/reports";
import { readRunnerUsage } from "@tedix/db/queries/work-items/runner-usage";
import { toJsonRecord } from "@tedix/db/utils/json";
import { usageTotals } from "../../lib/agent-usage-summary";
import { readOrganizationAttemptPricing } from "../../services/organization-runner-pricing";
import {
	AUTHZ,
	withAuthorization,
	userHoldsPermission,
} from "../orpc-authorization";
import {
	base,
	type BaseContext,
	createError,
	ErrorCodes,
	withFleetAuthority,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	requestBudgetOverrideForAdmin,
	requestBudgetOverrideForTedi,
} from "./mcp-payments-budget-override";
import {
	actorId,
	assertTediBelongsToOrg,
	resolveOrganizationId,
} from "./mcp-payments-context";
import {
	buildSpendTotals,
	normalizePaymentAccount,
	normalizePaymentEvent,
	normalizePaymentReservation,
	paymentAccountId,
	paymentPolicyId,
	toSqlTimestamp,
} from "./mcp-payments-records";
import {
	requireVerificationBudgetTarget,
	verificationBudgetTarget,
} from "./mcp-payments-verification-budget";

const mcpPaymentsOs = implement(mcpPaymentsContract).$context<BaseContext>();
const authedOs = mcpPaymentsOs.use(withAuth);
const fixtureOs = authedOs.use(withFleetAuthority).use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Only the designated verified agent in the isolated test organization can change its test budget.",
		},
		"mcp:settings.write",
	),
);

/**
 * Agents get no billing figures. The designated verified agent is let past that
 * rule only to read back the isolated test budget it set itself.
 */
const billingReadUnlessTestBudget = base.middleware((options, input, output) =>
	verificationBudgetTarget(options.context)
		? options.next()
		: AUTHZ.billingRead(options, input, output),
);

const listEventsProcedure = authedOs.listEvents
	.use(withFleetAuthority)
	.use(AUTHZ.billingRead)
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		const events = await listMcpPaymentEvents(context.db, {
			organizationId,
			appSlug: input.appSlug,
			toolId: input.toolId,
			requirementId: input.requirementId,
			tediId: input.tediId,
			status: input.status,
			limit: input.limit,
		});

		return { events: events.map(normalizePaymentEvent) };
	});

const requestBudgetOverrideProcedure = authedOs.requestBudgetOverride
	.use(withFleetAuthority)
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"A person needs billing:read; a tedi may only request review of its own rejected event in the same organization.",
			},
			"mcp:messaging.write",
		),
	)
	.handler(async ({ input, context }) => {
		if (context.authType === "user") {
			const userId = context.user?.sub;
			if (!userId || !userHoldsPermission(context, "billing:read")) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Insufficient permissions. Required: billing:read",
				);
			}
			const organizationId = await resolveOrganizationId(context);
			return requestBudgetOverrideForAdmin(
				context,
				organizationId,
				userId,
				input,
			);
		}
		const tediId = context.tediId;
		const forwardedTediId =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		if (
			!tediId ||
			(context.authType !== "tedi" &&
				(context.authType !== "service-binding" || forwardedTediId !== tediId))
		) {
			throw createError(ErrorCodes.FORBIDDEN, "A tedi identity is required");
		}
		const organizationId = await resolveOrganizationId(context);
		return requestBudgetOverrideForTedi(context, organizationId, tediId, input);
	});

const getReceiptProcedure = authedOs.getReceipt
	.use(withFleetAuthority)
	.use(AUTHZ.billingRead)
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		const receipt = await getMcpPaymentReceiptById(context.db, {
			id: input.id,
			organizationId,
		});
		if (!receipt) {
			throw createError(ErrorCodes.NOT_FOUND, "Payment receipt not found");
		}

		const events = await listMcpPaymentEventsByRequirementForOrg(context.db, {
			requirementId: receipt.requirementId,
			organizationId,
		});

		return {
			receipt: normalizePaymentEvent(receipt),
			events: events.map(normalizePaymentEvent),
		};
	});

const spendSummaryProcedure = authedOs.spendSummary
	.use(withFleetAuthority)
	.use(AUTHZ.billingRead)
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		const now = Date.now();
		const from = new Date(now - input.lastHours * 60 * 60 * 1000);
		const since = toSqlTimestamp(from);
		const narrowed = Boolean(input.tediId || input.appSlug || input.toolId);
		const [summary, agentRuns, scheduledWorkflowUsage] = await Promise.all([
			getMcpPaymentSpendSummary(context.db, {
				organizationId,
				tediId: input.tediId,
				appSlug: input.appSlug,
				toolId: input.toolId,
				since,
				limit: input.limit,
			}),
			narrowed
				? undefined
				: readOrganizationAttemptPricing(context, organizationId).then(
						(attemptPricing) =>
							readRunnerUsage(context.db, {
								orgId: organizationId,
								from: from.toISOString(),
								to: new Date(now).toISOString(),
								hourly: input.lastHours <= 24,
								attemptPricing,
							}),
					),
			input.groupBy === "skillId"
				? listScheduledWorkflowUsageBySkill(context.db, {
						organizationId,
						runtimeEnvironment: context.env.ENVIRONMENT,
						tediId: input.tediId,
						from: from.toISOString(),
						to: new Date(now).toISOString(),
						limit: input.limit,
					})
				: undefined,
		]);

		return {
			lastHours: input.lastHours,
			since,
			summary,
			totals: buildSpendTotals(summary),
			agentUsage: agentRuns ? usageTotals(agentRuns.groups) : undefined,
			...(scheduledWorkflowUsage ? { scheduledWorkflowUsage } : {}),
		};
	});

const listPoliciesProcedure = authedOs.listPolicies
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Everyone but the designated verified agent also passes the billing:read guard below.",
			},
			"billing:read",
		),
	)
	.use(billingReadUnlessTestBudget)
	.handler(async ({ input, context }) => {
		const target = verificationBudgetTarget(context);
		if (target) {
			const policy = await getMcpPaymentPolicyById(context.db, target);
			const matches =
				policy &&
				!input.tediId &&
				(!input.appSlug || policy.appSlug === input.appSlug) &&
				(!input.toolId || policy.toolId === input.toolId) &&
				(input.enabled === undefined || policy.enabled === input.enabled);
			return {
				policies: matches ? [policy] : [],
				verificationBudget: true as const,
			};
		}
		const organizationId = await resolveOrganizationId(context);
		await assertTediBelongsToOrg(context, input.tediId, organizationId);
		const policies = await listMcpPaymentPolicies(context.db, {
			organizationId,
			tediId: input.tediId,
			appSlug: input.appSlug,
			toolId: input.toolId,
			enabled: input.enabled,
			limit: input.limit,
		});
		return { policies };
	});

const setBudgetPolicyProcedure = authedOs.setBudgetPolicy
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		await assertTediBelongsToOrg(context, input.tediId, organizationId);
		const policy = await upsertMcpPaymentPolicy(context.db, {
			id: paymentPolicyId({
				organizationId,
				tediId: input.tediId,
				appSlug: input.appSlug,
				toolId: input.toolId,
				currency: input.currency,
				network: input.network,
			}),
			organizationId,
			tediId: input.tediId ?? null,
			appSlug: input.appSlug ?? null,
			toolId: input.toolId ?? null,
			currency: input.currency,
			network: input.network,
			enabled: input.enabled,
			maxAmount: input.maxAmount,
			maxTransactionAmount: input.maxTransactionAmount,
			allowedRecipients: input.allowedRecipients,
			allowedTools: input.allowedTools,
			windowSeconds: input.windowSeconds,
			mode: input.mode,
			createdBy: actorId(context),
			updatedBy: actorId(context),
		});
		return { policy };
	});

const setVerificationBudgetProcedure = fixtureOs.setVerificationBudget.handler(
	async ({ input, context }) => {
		const target = requireVerificationBudgetTarget(context);
		const policy = await upsertMcpPaymentPolicy(context.db, {
			...target,
			...input,
			enabled: true,
			createdBy: context.externalAgentPrincipalId,
			updatedBy: context.externalAgentPrincipalId,
		});
		return { policy };
	},
);

const disableVerificationBudgetProcedure =
	fixtureOs.disableVerificationBudget.handler(async ({ input, context }) => {
		const target = requireVerificationBudgetTarget(context);
		if (input.id !== target.id)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the Payments test budget can be disabled",
			);
		const policy = await disableMcpPaymentPolicy(context.db, {
			...target,
			updatedBy: context.externalAgentPrincipalId ?? null,
		});
		if (!policy)
			throw createError(ErrorCodes.NOT_FOUND, "Payments test budget not found");
		return { policy };
	});

const getEffectivePolicyProcedure = authedOs.getEffectivePolicy
	.use(AUTHZ.billingRead)
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		await assertTediBelongsToOrg(context, input.tediId, organizationId);
		const policy = await getEffectiveMcpPaymentPolicy(context.db, {
			organizationId,
			tediId: input.tediId,
			appSlug: input.appSlug,
			toolId: input.toolId,
			currency: input.currency,
			network: input.network,
		});
		return { policy };
	});

const disablePolicyProcedure = authedOs.disablePolicy
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		const existing = await getMcpPaymentPolicyById(context.db, {
			id: input.id,
			organizationId,
		});
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Payment policy not found");
		}
		const policy = await disableMcpPaymentPolicy(context.db, {
			id: input.id,
			organizationId,
			updatedBy: actorId(context),
		});
		if (!policy) {
			throw createError(ErrorCodes.NOT_FOUND, "Payment policy not found");
		}
		return { policy };
	});

const listAccountsProcedure = authedOs.listAccounts
	.use(AUTHZ.billingRead)
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		await assertTediBelongsToOrg(context, input.tediId, organizationId);
		const accounts = await listMcpPaymentAccounts(context.db, {
			organizationId,
			tediId: input.tediId,
			appSlug: input.appSlug,
			network: input.network,
			asset: input.asset,
			status: input.status,
			limit: input.limit,
		});
		return { accounts: accounts.map(normalizePaymentAccount) };
	});

const registerAccountProcedure = authedOs.registerAccount
	.use(withAuthorization("billing:manage", "billing:write"))
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		await assertTediBelongsToOrg(context, input.tediId, organizationId);
		const account = await upsertMcpPaymentAccount(context.db, {
			id: paymentAccountId({
				organizationId,
				tediId: input.tediId,
				appSlug: input.appSlug,
				network: input.network,
				asset: input.asset,
				publicAddress: input.publicAddress,
			}),
			organizationId,
			tediId: input.tediId ?? null,
			appSlug: input.appSlug ?? null,
			label: input.label,
			network: input.network,
			asset: input.asset,
			publicAddress: input.publicAddress,
			status: input.status,
			custodyMode: input.custodyMode,
			signerProvider: input.signerProvider,
			metadata:
				input.metadata === undefined ? undefined : toJsonRecord(input.metadata),
			createdBy: actorId(context),
			updatedBy: actorId(context),
		});
		return { account: normalizePaymentAccount(account) };
	});

const listReservationsProcedure = authedOs.listReservations
	.use(AUTHZ.billingRead)
	.handler(async ({ input, context }) => {
		const organizationId = await resolveOrganizationId(context);
		await assertTediBelongsToOrg(context, input.tediId, organizationId);
		const reservations = await listMcpPaymentReservations(context.db, {
			organizationId,
			tediId: input.tediId,
			appSlug: input.appSlug,
			toolId: input.toolId,
			requirementId: input.requirementId,
			status: input.status,
			limit: input.limit,
		});
		return { reservations: reservations.map(normalizePaymentReservation) };
	});

export const mcpPaymentsContractRouter = mcpPaymentsOs.router({
	listEvents: listEventsProcedure,
	requestBudgetOverride: requestBudgetOverrideProcedure,
	getReceipt: getReceiptProcedure,
	spendSummary: spendSummaryProcedure,
	listPolicies: listPoliciesProcedure,
	setBudgetPolicy: setBudgetPolicyProcedure,
	setVerificationBudget: setVerificationBudgetProcedure,
	disableVerificationBudget: disableVerificationBudgetProcedure,
	getEffectivePolicy: getEffectivePolicyProcedure,
	disablePolicy: disablePolicyProcedure,
	listAccounts: listAccountsProcedure,
	registerAccount: registerAccountProcedure,
	listReservations: listReservationsProcedure,
});
