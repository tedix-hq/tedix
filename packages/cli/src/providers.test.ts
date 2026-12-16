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
	expect(providersTable([])).toBe("No providers are set up.");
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
	expect(header?.split(/\s{2,}/)).toEqual([
		"ID",
		"Name",
		"Kind",
		"On",
		"Status",
		"Spend",
	]);
	expect(row?.split(/\s{2,}/)).toEqual([
		"codex",
		"Codex",
		"subscription",
		"on",
		"working",
		"$1.50",
	]);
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

test("providers list puts sources named in sourceOrder first", async () => {
	const { codex, cursor, tedi } = platformRunnerPolicy.providers!;
	const output = await listProviders(
		{
			...platformRunnerPolicy,
			providers: { codex: codex!, cursor: cursor!, tedi: tedi! },
			sourceOrder: ["tedi", "cursor"],
		},
		true,
	);
	const { providers } = JSON.parse(output) as { providers: { id: string }[] };
	expect(providers.map(({ id }) => id)).toEqual(["tedi", "cursor", "codex"]);
});

test("providers list reports a spend limit and the latest check for a provider", async () => {
	const { codex, cursor } = platformRunnerPolicy.providers!;
	const output = await listProviders(
		{
			...platformRunnerPolicy,
			providers: {
				codex: { ...codex!, enabled: true, monthlySpendLimitUsd: 5 },
				cursor: { ...cursor!, enabled: true },
			},
			sourceOrder: ["codex", "cursor"],
		},
		true,
		{
			checks: [
				{ providerId: "codex", checkedAt: "2026-12-02T00:00:00Z", ok: true },
				{ providerId: "cursor", checkedAt: "2026-12-02T00:00:00Z", ok: false },
				{ providerId: "cursor", checkedAt: "2026-12-03T00:00:00Z", ok: true },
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
		["codex", "spend limit reached"],
		["cursor", "working"],
	]);
});

test("provider status uses the spend limit first, then the latest scheduled check", () => {
	const spend = {
		providerId: "p",
		costUsd: 10,
		lastSuccessAt: "2026-12-01T00:00:00Z",
		lastErrorAt: null,
	} as Parameters<typeof statusOf>[1];
	expect(statusOf(true, spend, [], 10)).toBe("spend limit reached");
	expect(statusOf(true, spend, [], 10.01)).toBe("working");
	expect(statusOf(false, spend, [], 1)).toBe("off");
	const checks = [
		{ providerId: "p", checkedAt: "2026-12-02T00:00:00Z", ok: false },
		{ providerId: "p", checkedAt: "2026-12-03T00:00:00Z", ok: true },
		{ providerId: "p", checkedAt: "2026-12-01T00:00:00Z", ok: false },
	];
	expect(statusOf(true, spend, checks)).toBe("working");
	expect(statusOf(true, spend, checks.slice(0, 1))).toBe("error");
	expect(statusOf(true, undefined, [])).toBe("not checked");
});

test("an unknown provider ID lists the testable providers, or says there are none", () => {
	expect(
		unknownProviderMessage("nope", {
			own: { kind: "api", apiKey: "k" },
			gw: { kind: "gateway", gateway: "openrouter" },
			sub: { kind: "subscription" },
			hollow: { kind: "gateway" },
		}),
	).toBe(
		'No provider "nope" in this organization. Testable providers: own, gw',
	);
	expect(
		unknownProviderMessage("nope", { sub: { kind: "subscription" } }),
	).toBe(
		'No provider "nope" in this organization. There are no testable providers.',
	);
});
