import { auditEvents } from "@tedix/db/schema-pg/tables/access";
import "@orpc/openapi/extensions/route";
import { createRouterClient, os } from "@orpc/server";
import * as z from "zod";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "./orpc";
import { osAudit } from "./os-audit";
import { ORGANIZATION_SETTINGS_AUDIT, WEB_PUSH_AUDIT } from "./settings-audit";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	const context = {
		db,
		organizationId: "org-a",
		authType: "user",
		userId: "person-a",
		user: { sub: "login-a" },
		headers: new Headers(),
		env: {},
	} as BaseContext;
	return { close, db, context };
}
const procedure = os
	.route({ method: "POST" })
	.input(z.unknown())
	.output(z.unknown());

describe("settings audit emission", () => {
	it("records both audit rows when the first resource ID lookup throws", async () => {
		const { close, db, context } = await setup();
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const builder = procedure.$context<BaseContext>().use(
				osAudit({
					instantiate: [
						{
							action: "os.workspace.created",
							resourceType: "workspace",
							resourceId: () => {
								throw new TypeError("PRIVATE-RESOLVER-DETAIL");
							},
						},
						{
							action: "os.blueprint.instantiated",
							resourceType: "blueprint",
							resourceId: () => "blueprint-a",
						},
					],
				}),
			);
			const client = createRouterClient(
				{ instantiate: builder.handler(() => ({ id: "workspace-a" })) },
				{ context },
			);
			await expect(client.instantiate({})).resolves.toEqual({
				id: "workspace-a",
			});

			const rows = await db.select().from(auditEvents);
			expect(rows).toHaveLength(2);
			expect(rows).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						action: "os.workspace.created",
						resourceId: null,
					}),
					expect.objectContaining({
						action: "os.blueprint.instantiated",
						resourceId: "blueprint-a",
					}),
				]),
			);
			expect(errorLog).toHaveBeenCalledWith(
				expect.stringContaining("os.workspace.created"),
				{ exception: { type: "TypeError" } },
			);
			expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
				"PRIVATE-RESOLVER-DETAIL",
			);
		} finally {
			errorLog.mockRestore();
			await close();
		}
	});

	it("records verified external agent attribution and the authorized cross-org key target", async () => {
		const { close, db, context } = await setup();
		try {
			context.externalAgentPrincipalId = "agent-a";
			context.externalAgentSessionId = "session-a";
			const builder = procedure
				.$context<BaseContext>()
				.use(osAudit(ORGANIZATION_SETTINGS_AUDIT));
			const client = createRouterClient(
				{
					createApiKey: builder.handler(() => ({
						apiKey: { id: "key-a" },
						rawKey: "PRIVATE-KEY",
					})),
				},
				{ context },
			);
			await client.createApiKey({ organizationId: "org-b" });
			const rows = await db.select().from(auditEvents);
			expect(rows).toMatchObject([
				{
					organizationId: "org-b",
					resourceId: "key-a",
					actorId: "agent-a",
					actorType: "external_agent",
					metadata: { sessionId: "session-a" },
				},
			]);
			expect(JSON.stringify(rows)).not.toContain("PRIVATE-KEY");
		} finally {
			await close();
		}
	});
	it("audits unscoped consent in the verified resource owner's organization", async () => {
		const { close, db, context } = await setup();
		try {
			context.organizationId = undefined;
			const builder = procedure
				.$context<BaseContext>()
				.use(osAudit(ORGANIZATION_SETTINGS_AUDIT));
			const client = createRouterClient(
				{
					stageMultiOrgMcpConsent: builder.handler(() => ({
						revision: "sign-in-a",
					})),
				},
				{ context },
			);
			await client.stageMultiOrgMcpConsent({
				resourceUrl: "https://example.test/mcp",
				clientId: "PRIVATE-CLIENT",
			});
			const rows = await db.select().from(auditEvents);
			expect(rows).toMatchObject([
				{
					organizationId: "org-a",
					actorId: "person-a",
					resourceId: "person-a",
					action: "organization.mcp_consent.staged",
				},
			]);
			expect(JSON.stringify(rows)).not.toContain("PRIVATE-CLIENT");
		} finally {
			await close();
		}
	});

	it("audits only enabled push subscriptions without recording their endpoint", async () => {
		const { close, db, context } = await setup();
		try {
			const builder = procedure
				.$context<BaseContext>()
				.use(osAudit(WEB_PUSH_AUDIT));
			let enabled = false;
			const client = createRouterClient(
				{ subscribe: builder.handler(() => ({ enabled })) },
				{ context },
			);
			const subscription = { endpoint: "PRIVATE-ENDPOINT" };
			await client.subscribe(subscription);
			expect(await db.select().from(auditEvents)).toEqual([]);
			enabled = true;
			await client.subscribe(subscription);
			const rows = await db.select().from(auditEvents);
			expect(rows).toMatchObject([{ resourceId: "person-a" }]);
			expect(JSON.stringify(rows)).not.toContain(subscription.endpoint);
		} finally {
			await close();
		}
	});
});

vi.mock("@tedix/db/queries/mcp-consent/verification", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/mcp-consent/verification")
	>()),
	getMcpConsentResource: vi.fn(async () => ({ organizationId: "org-a" })),
}));
