import { organizations } from "../schema-pg/tables/access";
import { mcpPaymentPolicies } from "../schema-pg/tables/mcp";
import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	getEffectiveMcpPaymentPolicy,
	upsertMcpPaymentPolicy,
} from "./mcp-payments-policies";

const ORG = "org-payment-guardrails";

async function makeDb() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.pg
		.insert(organizations)
		.values({ id: ORG, name: ORG, slug: ORG });
	return fixture;
}

describe("managed MCP payment guardrails", () => {
	it("persists, resolves, and clears the cap and allow lists", async () => {
		const { db, pg } = await makeDb();
		const base = {
			id: "policy-1",
			organizationId: ORG,
			tediId: null,
			appSlug: null,
			toolId: null,
			currency: "USDC",
			network: "solana:devnet",
			enabled: true,
			maxAmount: "10",
			windowSeconds: 3600,
			mode: "enforce" as const,
		};
		await upsertMcpPaymentPolicy(db, {
			...base,
			maxTransactionAmount: "0.02",
			allowedRecipients: ["recipient-a"],
			allowedTools: ["paymesh-demo:premium_research_brief"],
		});
		const target = {
			organizationId: ORG,
			tediId: null,
			appSlug: "paymesh-demo",
			toolId: "premium_research_brief",
			currency: "USDC",
			network: "solana:devnet",
		};
		await expect(
			getEffectiveMcpPaymentPolicy(db, target),
		).resolves.toMatchObject({
			maxTransactionAmount: "0.02",
			allowedRecipients: ["recipient-a"],
			allowedTools: ["paymesh-demo:premium_research_brief"],
		});
		await upsertMcpPaymentPolicy(db, { ...base, maxAmount: "20" });
		await expect(
			getEffectiveMcpPaymentPolicy(db, target),
		).resolves.toMatchObject({
			maxAmount: "20",
			maxTransactionAmount: "0.02",
			allowedRecipients: ["recipient-a"],
			allowedTools: ["paymesh-demo:premium_research_brief"],
		});
		await upsertMcpPaymentPolicy(db, {
			...base,
			maxTransactionAmount: null,
			allowedRecipients: null,
			allowedTools: null,
		});
		await expect(
			getEffectiveMcpPaymentPolicy(db, target),
		).resolves.toMatchObject({
			maxTransactionAmount: null,
			allowedRecipients: null,
			allowedTools: null,
		});
		expect(await pg.$count(mcpPaymentPolicies)).toBe(1);
	});
});
