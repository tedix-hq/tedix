import { expect, spyOn, test } from "bun:test";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	providersTable,
	runProvidersCommand,
	statusOf,
	unknownProviderMessage,
	type ProvidersCommandContext,
} from "./providers";
import * as workNative from "./work-native";

test("providers list prints a header with a Name column, and a sentence when empty", () => {
	expect(providersTable([])).toMatch(/no providers/i);
	const [header, row] = providersTable([
		{
			id: "codex",
			name: "Codex",
			kind: "subscription",
			enabled: true,
			status: "working",
			spendUsd: 1.5,
		},
	]).split("\n");
	const columns = header!.split(/\s{2,}/);
	const cells = row!.split(/\s{2,}/);
	expect(cells[columns.indexOf("Name")]).toBe("Codex");
	expect(cells[columns.indexOf("Spend")]).toBe("$1.50");
});

async function listProviders(
	policy: OrganizationRunnerPolicy,
	json: boolean,
	spend: { checks?: unknown[]; providers?: unknown[] } = {},
) {
	const call = spyOn(workNative, "callConfiguredNativeTool").mockImplementation(
		async (_ctx, tool) => {
			switch (tool) {
				case "tedis.get_runner_policy":
					return {
						current: {
							revision: 1,
							updatedAt: "2026-12-01T00:00:00Z",
							updatedBy: "fixture-admin",
							policy,
						},
					};
				case "tedis.get_provider_key_spend":
					return {
						since: "2026-12-01T00:00:00Z",
						checks: [],
						providers: [],
						excludes: [],
						runnerBedrock: {
							costUsd: 0,
							calls: 0,
							unpricedCalls: 0,
							tokens: 0,
							daily: [],
							models: [],
						},
						...spend,
					};
				default:
					throw new Error(`Unexpected tool ${tool}`);
			}
		},
	);
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		const ctx: ProvidersCommandContext = {
			client: {} as ProvidersCommandContext["client"],
			workspace: "fixture",
			json,
			positionals: ["list"],
		};
		expect(await runProvidersCommand(ctx)).toBe(0);
		return log.mock.lastCall![0] as string;
	} finally {
		log.mockRestore();
		call.mockRestore();
	}
}

test("providers list prints the platform providers when the policy omits them", async () => {
	const { providers, ...policy } = platformRunnerPolicy;
	const output = await listProviders(policy, false);
	const ids = output
		.split("\n")
		.slice(1)
		.map((row) => row.split(/\s{2,}/)[0]);
	expect(ids.sort()).toEqual(Object.keys(providers!).sort());
});

test("providers list reports each provider's status in policy order", async () => {
	const { codex, cursor, tedi } = platformRunnerPolicy.providers!;
	const output = await listProviders(
		{
			...platformRunnerPolicy,
			providers: {
				codex: { ...codex!, enabled: true, monthlySpendLimitUsd: 5 },
				cursor: { ...cursor!, enabled: true },
				tedi: { ...tedi!, enabled: true },
			},
			sourceOrder: ["tedi", "cursor"],
		},
		true,
		{
			checks: [
				{ providerId: "cursor", checkedAt: "2026-12-01T00:00:00Z", ok: false },
				{ providerId: "cursor", checkedAt: "2026-12-03T00:00:00Z", ok: true },
				{ providerId: "cursor", checkedAt: "2026-12-02T00:00:00Z", ok: false },
				{ providerId: "codex", checkedAt: "2026-12-04T00:00:00Z", ok: false },
			],
			providers: [
				{
					providerId: "codex",
					costUsd: 5,
					calls: 1,
					lastSuccessAt: "2026-12-02T00:00:00Z",
					lastErrorAt: null,
					lastErrorModel: null,
					daily: [],
					models: [],
				},
			],
		},
	);
	const { providers } = JSON.parse(output) as {
		providers: { id: string; status: string }[];
	};
	expect(providers.map(({ id, status }) => [id, status])).toEqual([
		["tedi", "not checked"],
		["cursor", "working"],
		["codex", "spend limit reached"],
	]);
});

test("a disabled provider stays off and a provider below its limit uses its health history", () => {
	const spend = {
		providerId: "p",
		costUsd: 10,
		lastSuccessAt: "2026-12-01T00:00:00Z",
		lastErrorAt: null,
	} as Parameters<typeof statusOf>[1];
	expect(statusOf(true, spend, [], 10.01)).toBe("working");
	expect(statusOf(false, spend, [], 1)).toBe("off");
	expect(
		statusOf(true, spend, [
			{ providerId: "p", checkedAt: "2026-12-02T00:00:00Z", ok: false },
		]),
	).toBe("error");
});

test("an unknown provider ID lists the testable providers, or says there are none", () => {
	expect(
		unknownProviderMessage("nope", {
			own: { kind: "api", apiKey: "k" },
			gw: { kind: "gateway", gateway: "openrouter" },
			sub: { kind: "subscription" },
			hollow: { kind: "gateway" },
		}),
	).toMatch(/: own, gw$/);
	expect(
		unknownProviderMessage("nope", { sub: { kind: "subscription" } }),
	).toMatch(/no testable providers/i);
});
