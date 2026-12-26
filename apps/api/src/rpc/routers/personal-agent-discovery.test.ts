import { createRouterClient } from "@orpc/server";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { OrganizationMetadataSchema } from "@tedix/api-contract/schemas/organization-metadata";
import type { BaseContext } from "../orpc";
import { osTenantContractRouter } from "./os-tenant";

let store: Awaited<ReturnType<typeof createMigratedPostgres>> | undefined;
const config = {
	domain: "alpha.example.com",
	mcpUrl: "https://mcp.alpha.example.com/mcp",
	description: "Shared tasks and results",
};
function client(service = true) {
	return createRouterClient(osTenantContractRouter, {
		context: {
			authType: "none",
			db: store!.db,
			env: { ENVIRONMENT: "test", API_URL: "https://api.example.test" },
			headers: new Headers(service ? { "X-Service-Binding": "true" } : {}),
			url: new URL("https://api/rpc/osTenant/personalAgentDiscovery"),
		} as BaseContext,
	});
}
const input = { organizationId: "org-alpha", hostname: config.domain };

describe("organization Personal Agent Protocol discovery", () => {
	beforeEach(async () => {
		store = await createMigratedPostgres();
		await store.engine.query(
			`INSERT INTO organizations (id,name,slug,features,metadata)
			 VALUES ('org-alpha', 'Alpha', 'alpha', $1, $2)`,
			[
				{ os: true },
				{
					personalAgentProtocol: config,
					contactEmail: "private@example.com",
				},
			],
		);
	});
	afterEach(async () => {
		const finished = store;
		store = undefined;
		await finished?.close();
	});
	it("requires a service binding", async () => {
		await expect(
			client(false).personalAgentDiscovery(input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
	it("publishes only the configured Company Agent endpoint and description", async () => {
		const companyAgent = {
			tediId: "00000000-0000-4000-8000-000000000001",
			description: "Public support",
			publicInstructions: "Private configuration must not appear in discovery",
		};
		await store!.engine.query("UPDATE organizations SET metadata = $1", [
			{ personalAgentProtocol: { ...config, companyAgent } },
		]);
		const discovery = await client().personalAgentDiscovery(input);
		expect(discovery?.agent).toEqual({
			protocols: [
				{
					type: "poppy",
					endpoint: `${config.mcpUrl}/poppy/conversations`,
					description: companyAgent.description,
				},
			],
		});
		expect(JSON.stringify(discovery)).not.toContain(
			companyAgent.publicInstructions,
		);
		expect(JSON.stringify(discovery)).not.toContain(companyAgent.tediId);
	});
	it("lists an extension only when something configured uses it", async () => {
		expect(await client().personalAgentDiscovery(input)).not.toHaveProperty(
			"extensions",
		);
		const tediId = "00000000-0000-4000-8000-000000000001";
		await store!.engine.query("UPDATE organizations SET metadata = $1", [
			{
				personalAgentProtocol: {
					...config,
					operations: {
						tediId,
						tools: { exchange_item: { action: "Exchange an item" } },
					},
					companyAgent: {
						tediId,
						description: "Public support",
						publicInstructions: "Public hours",
						messageContent: {
							links: {
								returns: {
									url: "https://alpha.example.com/returns",
									title: "Returns",
								},
							},
						},
					},
				},
			},
		]);
		expect((await client().personalAgentDiscovery(input))?.extensions).toEqual({
			operations: [{ version: "3" }],
			links: [{ version: "1" }],
		});
	});
	it("does not publish another host or an unconfigured organization", async () => {
		expect(
			await client().personalAgentDiscovery({
				...input,
				hostname: "other.example.com",
			}),
		).toBeNull();
		expect(
			await client().personalAgentDiscovery({
				...input,
				organizationId: "missing",
			}),
		).toBeNull();
		await store!.engine.exec("UPDATE organizations SET metadata='{}'");
		expect(await client().personalAgentDiscovery(input)).toBeNull();
	});
	it.each(['{"os":false}', "null"])(
		"does not publish an unprovisioned organization (%s)",
		async (features) => {
			await store!.engine.query("UPDATE organizations SET features = $1", [
				features,
			]);
			expect(await client().personalAgentDiscovery(input)).toBeNull();
		},
	);
	it("withdraws discovery for offboarding organizations and malformed stored data", async () => {
		for (const metadata of [
			{ cancelledAt: "2026-01-01", personalAgentProtocol: config },
			{
				personalAgentProtocol: { ...config, mcpUrl: "http://example.com/mcp" },
			},
		]) {
			await store!.engine.query("UPDATE organizations SET metadata = $1", [
				metadata,
			]);
			expect(await client().personalAgentDiscovery(input)).toBeNull();
		}
	});
	it.each([
		"http://example.com/mcp",
		"https://user:password@example.com/mcp",
		"https://example.com/mcp#secret",
	])("rejects unsafe published URLs (%s)", (mcpUrl) => {
		expect(
			OrganizationMetadataSchema.safeParse({
				personalAgentProtocol: { ...config, mcpUrl },
			}).success,
		).toBe(false);
	});
});
