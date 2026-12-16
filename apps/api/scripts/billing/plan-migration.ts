#!/usr/bin/env bun
/**
 * Dry run of moving existing organizations to the new plans (pricing strategy
 * 22 Nov 2026). It reads an inventory a platform admin exported and prints the
 * migration list: each organization's target plan and switch date, and the
 * top-up grants that carry its unused included credits over for 12 months.
 * It never writes to Tedix or Stripe.
 *
 *   bun run billing:plan-migration --inventory /private/inventory.json [--notice-days 14]
 *
 * The inventory holds, per organization, `billing.get_billing_overview` and
 * `billing.list_top_up_purchases` as read for that organization, plus what
 * only people know: whether it has a contract, an optional target plan chosen
 * by the owner, and `ownerHold` for a switch that waits for the owner.
 *
 * Rules: internal organizations keep their internal plan. Others move at the
 * first period start at least `--notice-days` after the inventory was taken.
 * Unused included credits become one top-up grant per organization, valid 12
 * months from the switch; existing top-ups are left as they are. The run exits
 * 1 when any organization would lose credits or its row cannot be planned.
 */

import { readFileSync } from "node:fs";
import {
	BILLING_CATALOG_PLAN_KEYS,
	BillingPlanKeySchema,
} from "@tedix/api-contract/schemas/billing";
import { GrantTopUpCreditsInputSchema } from "@tedix/api-contract/schemas/billing-credits";
import { TOP_UP_VALID_MONTHS } from "@tedix/api-contract/utils/credit-pricing";
import { z } from "zod";

const credits = z.number().int().nonnegative().safe();
const instant = z.iso.datetime({ offset: true });
const catalogPlanKey = z.enum(BILLING_CATALOG_PLAN_KEYS);

const InventoryOrganizationSchema = z.strictObject({
	organizationId: z.string().min(1),
	name: z.string().min(1),
	contract: z.enum(["yes", "no", "unknown"]),
	targetPlan: catalogPlanKey.optional(),
	ownerHold: z.boolean().default(false),
	overview: z.object({
		account: z.object({
			status: z.enum(["trial", "active", "past_due", "cancelled", "suspended"]),
			billingMode: z.enum(["trial", "stripe", "invoice", "internal"]),
			hasPaidPlan: z.boolean().optional(),
			hasStripeCustomer: z.boolean(),
			periodStart: instant,
			periodEnd: instant,
		}),
		plan: z.object({ key: BillingPlanKeySchema }),
		credits: z.object({
			remainingIncludedCredits: credits,
			topUpCredits: credits,
		}),
	}),
	topUps: z.array(
		z.object({
			id: z.string(),
			credits,
			purchasedAt: instant,
			expiresAt: instant,
		}),
	),
});

export const MigrationInventorySchema = z.strictObject({
	capturedAt: instant,
	organizations: z.array(InventoryOrganizationSchema).min(1),
});
export type MigrationInventory = z.input<typeof MigrationInventorySchema>;

const MAX_GRANT_CREDITS = GrantTopUpCreditsInputSchema.shape.credits.maxValue!;

export type MigrationStatus =
	| "keep_internal"
	| "already_on_new_plan"
	| "scheduled"
	| "waiting_owner_approval"
	| "blocked";

export interface MigrationRow {
	organizationId: string;
	name: string;
	currentPlan: string;
	billingMode: string;
	targetPlan: string | null;
	switchAt: string | null;
	status: MigrationStatus;
	reason: string;
	/** Unused included credits and existing top-ups at the inventory time. */
	creditsBefore: number;
	/** Existing top-ups plus planned carry-over grants after the switch. */
	creditsAfter: number;
	grants: {
		organizationId: string;
		credits: number;
		idempotencyKey: string;
		reason: string;
		expiresAt: string;
	}[];
}

function addMonths(at: Date, months: number) {
	const next = new Date(at);
	const day = next.getUTCDate();
	next.setUTCDate(1);
	next.setUTCMonth(next.getUTCMonth() + months);
	const lastDay = new Date(
		Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0),
	).getUTCDate();
	next.setUTCDate(Math.min(day, lastDay));
	return next;
}

/** The first period start at least `noticeDays` after `capturedAt`. */
function switchDate(
	periodStart: string,
	periodEnd: string,
	capturedAt: string,
	noticeDays: number,
) {
	const start = new Date(periodStart);
	const end = new Date(periodEnd);
	const months = end.getTime() - start.getTime() > 300 * 86_400_000 ? 12 : 1;
	const earliest = Date.parse(capturedAt) + noticeDays * 86_400_000;
	let next = end;
	while (next.getTime() < earliest) next = addMonths(next, months);
	return next;
}

function proposedPlan(
	org: z.output<typeof InventoryOrganizationSchema>,
): string | null {
	if (org.targetPlan) return org.targetPlan;
	if (org.contract === "yes") return "enterprise";
	if (org.contract === "unknown") return null;
	return org.overview.account.hasPaidPlan ? "startup" : "solo";
}

export function planMigration(
	input: MigrationInventory,
	options: { noticeDays: number },
) {
	const inventory = MigrationInventorySchema.parse(input);
	const seen = new Set<string>();
	const rows: MigrationRow[] = inventory.organizations.map((org) => {
		const { account, plan, credits: balance } = org.overview;
		const creditsBefore =
			balance.remainingIncludedCredits + balance.topUpCredits;
		const row: MigrationRow = {
			organizationId: org.organizationId,
			name: org.name,
			currentPlan: plan.key,
			billingMode: account.billingMode,
			targetPlan: null,
			switchAt: null,
			status: "blocked",
			reason: "",
			creditsBefore,
			creditsAfter: creditsBefore,
			grants: [],
		};
		if (seen.has(org.organizationId))
			return { ...row, reason: "Organization listed more than once" };
		seen.add(org.organizationId);
		if (account.billingMode === "internal")
			return {
				...row,
				targetPlan: "internal",
				status: "keep_internal",
				reason: "Internal organizations keep an internal plan",
			};
		if (
			(BILLING_CATALOG_PLAN_KEYS as readonly string[]).includes(plan.key) &&
			!org.targetPlan
		)
			return {
				...row,
				targetPlan: plan.key,
				status: "already_on_new_plan",
				reason: "Already on a new plan",
			};
		if (account.status === "cancelled" || account.status === "suspended")
			return {
				...row,
				reason: `Account is ${account.status}; the owner decides what happens to its credits`,
			};

		const at = switchDate(
			account.periodStart,
			account.periodEnd,
			inventory.capturedAt,
			options.noticeDays,
		);
		const switchAt = at.toISOString();
		const expiresAt = addMonths(at, TOP_UP_VALID_MONTHS).toISOString();
		const carry = balance.remainingIncludedCredits;
		const grants: MigrationRow["grants"] = [];
		for (let left = carry, part = 1; left > 0; part++) {
			const amount = Math.min(left, MAX_GRANT_CREDITS);
			grants.push({
				organizationId: org.organizationId,
				credits: amount,
				idempotencyKey: `plan-migration:${org.organizationId}:${switchAt}:${part}`,
				reason: `Unused plan credits carried over at the switch to the new plans on ${switchAt.slice(0, 10)}`,
				expiresAt,
			});
			left -= amount;
		}
		const creditsAfter =
			balance.topUpCredits + grants.reduce((sum, g) => sum + g.credits, 0);
		const targetPlan = proposedPlan(org);
		const hold = org.ownerHold || targetPlan === null;
		return {
			...row,
			targetPlan,
			switchAt,
			grants,
			creditsAfter,
			status: hold ? "waiting_owner_approval" : "scheduled",
			reason: org.ownerHold
				? "Waiting for the owner's approval of the invoice change and customer message"
				: targetPlan === null
					? "Contract status unknown: Enterprise with a contract, otherwise Startup"
					: "Moves at its next period start after notice",
		};
	});

	const lost = rows.filter((row) => row.creditsAfter < row.creditsBefore);
	const blocked = rows.filter((row) => row.status === "blocked");
	const keys = rows.flatMap((row) => row.grants.map((g) => g.idempotencyKey));
	const totals = {
		organizations: rows.length,
		creditsBefore: rows.reduce((sum, row) => sum + row.creditsBefore, 0),
		creditsAfter: rows.reduce((sum, row) => sum + row.creditsAfter, 0),
		carriedOver: rows.reduce(
			(sum, row) => sum + row.grants.reduce((s, g) => s + g.credits, 0),
			0,
		),
	};
	return {
		capturedAt: inventory.capturedAt,
		noticeDays: options.noticeDays,
		rows,
		totals,
		ok:
			lost.length === 0 &&
			blocked.length === 0 &&
			new Set(keys).size === keys.length,
		lostCredits: lost.map((row) => row.organizationId),
		blocked: blocked.map((row) => row.organizationId),
	};
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const value = (flag: string) => {
		const index = args.indexOf(flag);
		return index === -1 ? undefined : args[index + 1];
	};
	const path = value("--inventory");
	if (!path) throw new Error("Pass --inventory <private JSON file>");
	const noticeDays = Number(value("--notice-days") ?? 14);
	if (!Number.isInteger(noticeDays) || noticeDays < 0)
		throw new Error("--notice-days must be a whole number of days");
	const result = planMigration(JSON.parse(readFileSync(path, "utf8")), {
		noticeDays,
	});
	console.log(JSON.stringify(result, null, 2));
	process.exit(result.ok ? 0 : 1);
}
