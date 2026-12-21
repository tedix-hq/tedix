import { describe, expect, it } from "vite-plus/test";
import type { RoutingDecisionDetail } from "../schemas/routing-mode";
import {
	explainRoutingDecision,
	policyRevisionAt,
	type PolicyRevisionRow,
} from "./routing-diagnostic";

type Choice = NonNullable<RoutingDecisionDetail["scoring"]>["choices"][number];

const at = "2026-12-17T22:00:00.000Z";

const route = (
	key: string,
	model: string,
	expectedSuccess: number,
	extra: Partial<Choice> = {},
): Choice => ({
	key,
	tool: "t3",
	model,
	effort: null,
	attempts: 0,
	expectedCostUsd: 1,
	measured: false,
	expectedSuccess,
	eligible: true,
	...extra,
});

// The policy lists Bedrock before Azure; Azure scores best and wins.
const bedrock = route("bedrock", "opencode/amazon-bedrock/opus", 0.6, {
	creditPool: {
		id: "aws",
		name: "AWS credits",
		asOf: "2026-12-15T22:00:00.000Z",
		expiresAt: "2027-06-01T00:00:00.000Z",
		originalUsd: 5000,
		remainingUsd: 4000,
		budget: null,
		windowSpentUsd: null,
		windowElapsed: null,
		constraint: "stale balance",
	},
});
const azure = route("azure", "opencode/azure/sol", 0.7);
const plan = route("plan", "claudeAgent/opus", 0.65, {
	costBasis: "subscription_share",
	allowance: { state: "ahead_of_pace", summary: null },
});

const revisions: PolicyRevisionRow[] = [
	{
		revision: 92,
		updatedAt: "2026-12-17T04:47:55.000Z",
		rules: [{ name: "general", routes: [{ executor: "t3", model: "x" }] }],
	},
	{
		revision: 93,
		updatedAt: "2026-12-17T18:08:31.439Z",
		rules: [
			{
				name: "general",
				routes: [
					{ executor: "t3", model: "opencode/amazon-bedrock/haiku" },
					{ executor: "t3", model: "opencode/amazon-bedrock/opus" },
					{ executor: "t3", model: "opencode/azure/sol" },
					{ executor: "t3", model: "claudeAgent/opus" },
				],
			},
		],
	},
];

describe("routing decision diagnostic", () => {
	const diagnostic = explainRoutingDecision({
		at,
		reason: null,
		detail: {
			chosenKey: azure.key,
			scoring: {
				chosen: azure.key,
				fallback: null,
				choices: [plan, bedrock, azure],
				summary: "",
			},
		},
		revision: policyRevisionAt(revisions, at),
	});

	it("keeps menu order apart from policy and score order", () => {
		expect(diagnostic.policyRevision?.revision).toBe(93);
		expect(
			diagnostic.routes.map(
				({ key, menuPosition, policyPosition, scoreRank }) => [
					key,
					menuPosition,
					policyPosition,
					scoreRank,
				],
			),
		).toEqual([
			["plan", 1, 4, 2],
			["bedrock", 2, 2, 3],
			["azure", 3, 3, 1],
		]);
		expect(diagnostic.chosen).toMatchObject({
			key: "azure",
			menuPosition: 3,
			firstEligibleInMenu: false,
			firstEligibleInPolicy: false,
			bestScore: true,
		});
		expect(
			diagnostic.routes.filter((r) => r.comparable).map((r) => r.key),
		).toEqual(["plan", "azure"]);
	});

	it("labels a stale or unreported balance unknown", () => {
		const [subscription, aws, credits] = diagnostic.routes;
		expect(aws!.balance).toMatchObject({
			freshness: "unknown",
			ageMinutes: 48 * 60,
		});
		expect(credits!.balance?.freshness).toBe("unknown");
		expect(subscription!.balance).toBeNull();
		expect(subscription!.allowance?.freshness).toBe("fresh");
	});
});
