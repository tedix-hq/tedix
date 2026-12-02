import { describe, expect, test } from "bun:test";
import { listAvailableWorkspaces } from "./account";

const discovered = [
	{
		callable: "acme_unified.list_all_mine",
		tool: "list_all_mine",
		authorized: true,
		schemaFreshness: { sourceRef: "organizations/listAllMine" },
	},
];
// Search answers the way the gateway does today: `{ results: [...] }`.
function client(value: unknown, discovery: unknown = { results: discovered }) {
	const sources: string[] = [];
	return {
		client: {
			runCode: async (source: string) => {
				sources.push(source);
				return {
					result: source.includes("discover.search") ? discovery : value,
				};
			},
		},
		sources,
	};
}

describe("listAvailableWorkspaces", () => {
	test("reads account memberships through the MCP gateway", async () => {
		const fake = client([
			{
				organizationId: "org-1",
				organizationSlug: "acme",
				organizationName: "Acme",
				mcpGatewayUrl: "https://acme-unified.mcp.tedix.dev/mcp",
				descopeTenantId: "org_acme",
			},
		]);

		await expect(
			listAvailableWorkspaces({ client: fake.client }),
		).resolves.toEqual([
			{
				org: "org-1",
				slug: "acme",
				name: "Acme",
				gatewayUrl: "https://acme-unified.mcp.tedix.dev/mcp",
				descopeTenantId: "org_acme",
			},
		]);
		expect(fake.sources[0]).toContain("discover.search");
		expect(fake.sources[1]).toContain("acme_unified.list_all_mine");
	});

	test("accepts a data envelope and skips malformed rows", async () => {
		const fake = client({
			data: [
				{ organizationId: "org-1", organizationSlug: "acme" },
				{ organizationId: "org-2" },
			],
		});
		const original = console.error;
		console.error = () => {};
		try {
			await expect(
				listAvailableWorkspaces({ client: fake.client }),
			).resolves.toEqual([
				{
					org: "org-1",
					slug: "acme",
					name: "acme",
					gatewayUrl: null,
					descopeTenantId: null,
				},
			]);
		} finally {
			console.error = original;
		}
	});

	test("surfaces gateway rejection values", async () => {
		const fake = client({ ok: false, error: "FORBIDDEN" });
		await expect(
			listAvailableWorkspaces({ client: fake.client }),
		).rejects.toThrow("FORBIDDEN");
	});

	test("rejects unauthorized, mismatched, and invalid callable discovery before dispatch", async () => {
		for (const discovery of [
			[],
			[{ ...discovered[0], authorized: false }],
			[
				{
					...discovered[0],
					schemaFreshness: { sourceRef: "other/listAllMine" },
				},
			],
			[{ ...discovered[0], callable: "x.list_all_mine();throw new Error()" }],
		]) {
			const fake = client([], discovery);
			await expect(
				listAvailableWorkspaces({ client: fake.client }),
			).rejects.toThrow("authorized organization list");
			expect(fake.sources).toHaveLength(1);
		}
	});

	test("wraps arguments inside args on untargeted Connect platform mounts and keeps direct tenant args unwrapped", async () => {
		const calls: unknown[] = [];
		const executeSnippet = async (
			source: string,
			discoveryRow: Record<string, unknown>,
			handler: (input: unknown) => Promise<unknown>,
		) => {
			if (source.includes("discover.search")) {
				return { result: { results: [discoveryRow] } };
			}
			const fn = new Function("tedix", `return (${source})();`) as (tedix: {
				list_all_mine: (input: unknown) => Promise<unknown>;
			}) => Promise<unknown>;
			return {
				result: await fn({
					list_all_mine: async (input) => {
						calls.push(input);
						return handler(input);
					},
				}),
			};
		};

		await expect(
			listAvailableWorkspaces({
				client: {
					runCode: (source) =>
						executeSnippet(
							source,
							{
								callable: "tedix.list_all_mine",
								tool: "list_all_mine",
								authorized: true,
								organization: "org-1",
								schemaFreshness: { sourceRef: "organizations/listAllMine" },
								parameters: {
									type: "object",
									properties: {
										organization: { type: "string" },
										args: {
											type: "object",
											properties: { limit: { type: "number" } },
										},
									},
									additionalProperties: false,
								},
							},
							async (input) => {
								const wrapped =
									input && typeof input === "object"
										? (input as Record<string, unknown>)
										: undefined;
								if (
									!wrapped ||
									typeof wrapped.args !== "object" ||
									wrapped.args === null ||
									Object.keys(wrapped).some(
										(key) => key !== "organization" && key !== "args",
									)
								) {
									throw new Error("Pass platform tool arguments inside args.");
								}
								return [
									{
										organizationId: "org-1",
										organizationSlug: "acme",
										organizationName: "Acme",
										mcpGatewayUrl: "https://acme-unified.mcp.tedix.dev/mcp",
										descopeTenantId: "org_acme",
									},
								];
							},
						),
				},
			}),
		).resolves.toEqual([
			{
				org: "org-1",
				slug: "acme",
				name: "Acme",
				gatewayUrl: "https://acme-unified.mcp.tedix.dev/mcp",
				descopeTenantId: "org_acme",
			},
		]);

		await expect(
			listAvailableWorkspaces({
				client: {
					runCode: (source) =>
						executeSnippet(
							source,
							{
								callable: "tedix.list_all_mine",
								tool: "list_all_mine",
								authorized: true,
								schemaFreshness: { sourceRef: "organizations/listAllMine" },
								parameters: {
									type: "object",
									properties: { limit: { type: "number" } },
								},
							},
							async (input) => {
								if (
									!input ||
									typeof input !== "object" ||
									"args" in input ||
									(input as { limit?: unknown }).limit !== 100
								) {
									throw new Error("Unrecognized key: args");
								}
								return [
									{
										organizationId: "org-2",
										organizationSlug: "tedix",
										organizationName: "Tedix",
										mcpGatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
										descopeTenantId: "org_tedix",
									},
								];
							},
						),
				},
			}),
		).resolves.toEqual([
			{
				org: "org-2",
				slug: "tedix",
				name: "Tedix",
				gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				descopeTenantId: "org_tedix",
			},
		]);

		expect(calls).toEqual([
			{ organization: "org-1", args: { limit: 100 } },
			{ limit: 100 },
		]);
	});
});
