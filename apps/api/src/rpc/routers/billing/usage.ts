/** Daily credit usage and agent usage reads. */

import type { BillingDailyUsage } from "@tedix/api-contract/schemas/billing";
import { listDailyCreditUsage } from "@tedix/db/queries/billing/dashboard";
import { monthlyAllowanceCredits } from "@tedix/api-contract/utils/credit-pricing";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { resolveBillingSettlementMode } from "../../../lib/billing-settlement-mode";
import { agentUsageDays, readAgentUsage } from "../../../services/agent-usage";
import { requireOrgId } from "../../org-scope";
import { withAuthorization } from "../../orpc-authorization";
import { withFleetAuthority } from "../../orpc";
import { withAuth } from "../../orpc-forwarded-identity";
import { os, requireCreditPool, billingOrganization } from "./shared";

const DAY_MS = 86_400_000;

export const getDailyUsageContract = os.getDailyUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context, input }) => {
		const organizationId = billingOrganization(context);
		const now = new Date();
		const midnight = Date.UTC(
			now.getUTCFullYear(),
			now.getUTCMonth(),
			now.getUTCDate(),
		);
		const nowIso = now.toISOString();
		const snapshot = await requireCreditPool(context, organizationId, nowIso);
		const from =
			input.window === "month"
				? snapshot.periodStart
				: new Date(
						Math.max(
							Date.parse(snapshot.periodStart),
							midnight - (input.window === "30d" ? 29 : 6) * DAY_MS,
						),
					).toISOString();
		const to = snapshot.periodEnd < nowIso ? snapshot.periodEnd : nowIso;
		if (from >= to) return [];

		const rows = await listDailyCreditUsage(context.db, {
			organizationId,
			from,
			to,
			periodStart: snapshot.periodStart,
		});
		const allowance = monthlyAllowanceCredits(snapshot);
		const days = new Map<string, BillingDailyUsage[number]>();
		for (
			let at = Date.parse(from.slice(0, 10));
			at < Date.parse(to);
			at += DAY_MS
		) {
			const day = new Date(at).toISOString().slice(0, 10);
			days.set(day, {
				day,
				aiPercent: 0,
				toolRunPercent: 0,
				toolPercent: 0,
				aiCredits: 0,
				toolRunCredits: 0,
				toolCredits: 0,
			});
		}
		for (const row of rows) {
			const day = days.get(row.day);
			if (!day) continue;
			const kind =
				row.kind === "ai" ? "ai" : row.kind === "code_run" ? "toolRun" : "tool";
			day[`${kind}Credits`] = row.credits;
			if (allowance > 0)
				day[`${kind}Percent`] = (row.credits * 100) / allowance;
		}
		return [...days.values()];
	});

export const getAgentUsageContract = os.getAgentUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context, input }) => {
		const { usage } = await readAgentUsage(
			context,
			requireOrgId(context),
			input,
		);
		return usage;
	});

/**
 * A read of its own: Cloudflare's billing API can take 2 s, and only two tabs
 * of the Usage page show these figures.
 */
export const getCloudflareUsageContract = os.getCloudflareUsage
	.use(withAuth)
	.use(withFleetAuthority)
	.use(withAuthorization("billing:read", "billing:read"))
	.handler(async ({ context, input }) => {
		if (
			resolveBillingSettlementMode(context.env) !== "managed" ||
			context.authType === "tedi" ||
			!isPlatformPrincipal(context)
		)
			return { cloudflare: null };
		const { readCloudflareUsageReport } =
			await import("../../../lib/cloudflare-usage-report");
		const now = Date.now();
		return {
			cloudflare: await readCloudflareUsageReport(context.env, {
				from: new Date(
					now - agentUsageDays[input.period] * DAY_MS,
				).toISOString(),
				to: new Date(now).toISOString(),
			}),
		};
	});
