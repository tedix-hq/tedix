import { expect, spyOn, test } from "bun:test";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	providersTable,
	runProvidersCommand,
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

async function listProviders(policy: OrganizationRunnerPolicy, json: boolean) {
	const call = spyOn(workNative, "callConfiguredNativeTool").mockImplementation(
		async (_ctx, tool) => {
			switch (tool) {
				case "dispatcher.get_runner_policy":
					return {
						current: {
							revision: 1,
							updatedAt: "2026-12-01T00:00:00Z",
							updatedBy: "fixture-admin",
							policy,
						},
					};
				case "dispatcher.get_provider_key_spend":
					return { since: "2026-12-01T00:00:00Z", checks: [], providers: [] };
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
