import type { WorkspaceConnectionSetupInput } from "@tedix/api-contract/schemas/workspace-connection-setup";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { workspaceConnectionSetup } from "./workspace-connection-setup";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

it("lets a private chat read and change app tools only as far as its sender may, and never returns a secret", async () => {
	const { db, engine, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, ORG, OTHER);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
	} as CloudflareEnv;
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('m-admin', '${ORG}', 'canonical-admin', 'admin@example.test', 'admin', 'active'),
			('m-robin', '${ORG}', 'canonical-robin', 'robin@example.test', 'member', 'active'),
			('m-gone', '${ORG}', 'canonical-gone', 'gone@example.test', 'admin', 'suspended'),
			('m-other', '${OTHER}', 'canonical-other', 'other@example.test', 'admin', 'active');
		${signInIdentities({ "canonical-admin": "admin", "canonical-robin": "robin", "canonical-gone": "gone", "canonical-other": "other" })}
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-admin', '${ORG}', 'Mine', 'private', 'admin', 'user', 'admin', '2026-11-01', '2026-11-01'),
			('ws-robin', '${ORG}', 'Robin', 'private', 'robin', 'user', 'robin', '2026-11-01', '2026-11-01'),
			('ws-gone', '${ORG}', 'Gone', 'private', 'gone', 'user', 'gone', '2026-11-01', '2026-11-01'),
			('ws-shared', '${ORG}', 'Team', 'org', 'admin', 'user', 'admin', '2026-11-01', '2026-11-01'),
			('ws-other', '${OTHER}', 'Other', 'private', 'other', 'user', 'other', '2026-11-01', '2026-11-01');
		INSERT INTO apps (id, organization_id, name, slug)
		VALUES ('33333333-3333-4333-8333-333333333333', '${ORG}', 'Orchard mail', 'orchard-mail');
		INSERT INTO app_tools (id, tool_type_id, title, app_id, tool_id, enabled)
		VALUES ('44444444-4444-4444-8444-444444444444', 'fixture', 'Send mail', '33333333-3333-4333-8333-333333333333', 'send-mail', false);
		INSERT INTO organization_secrets (id, organization_id, name, encrypted_value, hint, created_at, updated_at)
		VALUES ('55555555-5555-4555-8555-555555555555', '${ORG}', 'orchard_token', 'never-read-this', 'hint-9f3k', '2026-11-01', '2026-11-01');
	`);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	onTestFinished(() => warn.mockRestore());
	const ask = (
		userId: string,
		workspaceId: string,
		call: WorkspaceConnectionSetupInput["call"],
		organizationId = ORG,
	) =>
		withCoreStore(env, () =>
			workspaceConnectionSetup(env, {
				organizationId,
				workspaceId,
				userId,
				turnId: "turn-1",
				call,
			}),
		);
	const enabled = async () =>
		(
			await engine.query<{ enabled: boolean }>(
				"SELECT enabled FROM app_tools WHERE tool_id = 'send-mail'",
			)
		).rows[0]?.enabled;
	const turnOn = {
		action: "setTool",
		app: "orchard-mail",
		tool: "send-mail",
		enabled: true,
	} as const;

	expect(await ask("admin", "ws-admin", { action: "apps" })).toMatchObject({
		status: "ok",
		result: { apps: [{ app: "orchard-mail", availableToAgents: false }] },
	});
	expect(
		await ask("admin", "ws-admin", { action: "tools", app: "orchard-mail" }),
	).toMatchObject({
		status: "ok",
		result: { tools: [{ tool: "send-mail", enabled: false }] },
	});
	const secrets = await ask("admin", "ws-admin", { action: "secretNames" });
	expect(secrets).toMatchObject({
		status: "ok",
		result: { secrets: [{ name: "orchard_token" }] },
	});
	expect(JSON.stringify(secrets)).not.toMatch(/never-read-this|9f3k/);

	for (const [userId, workspaceId, organizationId] of [
		["robin", "ws-robin"],
		["admin", "ws-shared"],
		["admin", "ws-robin"],
		["gone", "ws-gone"],
		["other", "ws-admin"],
		["other", "ws-other", OTHER],
	] as const)
		expect(
			await ask(userId, workspaceId, turnOn, organizationId),
			`${userId} in ${workspaceId}`,
		).toMatchObject({ status: "refused" });
	expect(await enabled()).toBe(false);

	expect(await ask("admin", "ws-admin", turnOn)).toEqual({
		status: "ok",
		result: { app: "orchard-mail", tool: "send-mail", enabled: true },
	});
	expect(await enabled()).toBe(true);

	const gateway = vi.fn(async (_url: string, init: RequestInit) => {
		const message = JSON.parse(String(init.body));
		return Response.json({
			jsonrpc: "2.0",
			id: message.id,
			result: {
				resultType: "complete",
				content: [{ type: "text", text: "GET /messages" }],
			},
		});
	});
	Object.assign(env, {
		MCP_URL: "https://mcp.example.test",
		MCP_SERVICE: { fetch: gateway },
	});
	const proxy = "66666666-6666-4666-8666-666666666666";
	const host = "77777777-7777-4777-8777-777777777777";
	const base = "88888888-8888-4888-8888-888888888888";
	await engine.exec(`
		INSERT INTO catalog.app_catalog (id, slug, name, connector_type, auth_types, last_synced_at)
		VALUES ('docs', 'public-docs', 'Documentation', 'MCP', '["NONE"]', '2026-12-01');
		INSERT INTO apps (id, organization_id, name, slug, catalog_app_id, source_app_id, metadata) VALUES
			('${base}', '${ORG}', 'Docs', 'docs', 'docs', NULL, '{}'),
			('${proxy}', '${ORG}', 'Docs installed', 'docs-test', 'docs', '${base}', '{"mcpConfig":{"aggregateApps":[{"appId":"${base}","slug":"docs"}]}}'),
			('${host}', '${ORG}', 'Gateway', 'test-unified', NULL, NULL, '{"mcpConfig":{"authMode":"authenticated","codeMode":true,"aggregateApps":[{"appId":"${proxy}","slug":"docs-test","prefix":"manual"}]}}');
		INSERT INTO app_tools (id, tool_type_id, title, app_id, tool_id, enabled, write_capability, config)
		VALUES ('read-docs', 'mcp', 'Search', '${base}', 'search', true, 'read', '{"transport":"mcp","mcpServerId":"docs","mcpToolName":"search","mcpServerUrl":"https://docs.example.test/mcp"}');
	`);
	expect(
		await ask("admin", "ws-admin", { action: "apps", query: "Docs installed" }),
	).toMatchObject({
		result: {
			apps: [{ app: "docs-test", catalogUrl: "/explore/apps/public-docs" }],
		},
	});
	const read = {
		action: "readTool",
		app: "docs-test",
		tool: "search",
		args: { query: "messages" },
	} as const;
	expect(
		await ask("admin", "ws-admin", { action: "tools", app: read.app }),
	).toMatchObject({
		result: { tools: [{ tool: "search", publicRead: true }] },
	});
	expect(await ask("admin", "ws-admin", read)).toMatchObject({
		status: "ok",
		result: { content: [{ text: "GET /messages" }] },
	});
	const init = gateway.mock.calls[0]![1];
	expect(new Headers(init.headers).get("X-Tedix-Host")).toBe(
		"test-unified.mcp.example.test",
	);
	expect(JSON.parse(String(init.body))).toMatchObject({
		method: "tools/call",
		params: {
			name: "manual__search",
			arguments: read.args,
			_meta: { "tedix/publicCatalogRead": { rowId: "read-docs" } },
		},
	});
	expect(
		await ask("admin", "ws-admin", { ...read, tool: "docs__search" }),
	).toMatchObject({ status: "ok" });
	expect(
		await ask("admin", "ws-admin", { ...read, tool: "other__search" }),
	).toMatchObject({ status: "refused" });
	await engine.exec(`UPDATE catalog.app_catalog SET mcp_endpoint_normalized='https://docs.example.test/mcp' WHERE id='docs';
 UPDATE app_tools SET config=jsonb_set(config,'{mcpServerId}','"prior-id"') WHERE id='read-docs'`);
	expect(
		await ask("admin", "ws-admin", { action: "tools", app: read.app }),
	).toMatchObject({ result: { tools: [{ tool: "search" }] } });
	expect(await ask("admin", "ws-admin", read)).toMatchObject({ status: "ok" });
	await engine.exec(
		`UPDATE catalog.app_catalog SET mcp_endpoint_normalized='https://other.example.test/mcp' WHERE id='docs'`,
	);
	expect(await ask("admin", "ws-admin", read)).toMatchObject({
		status: "refused",
	});
	await engine.exec(
		`UPDATE catalog.app_catalog SET mcp_endpoint_normalized='https://docs.example.test/mcp' WHERE id='docs'`,
	);
	await engine.exec(
		`UPDATE app_tools SET write_capability = NULL WHERE id = 'read-docs'`,
	);
	expect(
		await ask("admin", "ws-admin", { action: "tools", app: read.app }),
	).toMatchObject({
		status: "refused",
		message: expect.stringContaining("no enabled public"),
	});
	expect(await ask("admin", "ws-admin", read)).toMatchObject({
		status: "refused",
	});
	await engine.exec(
		`UPDATE app_tools SET write_capability = 'read' WHERE id = 'read-docs'`,
	);
	await engine.exec(
		`UPDATE apps SET metadata = '{"mcpConfig":{"authMode":"authenticated","codeMode":true,"aggregateApps":[]}}' WHERE id = '${host}'`,
	);
	expect(await ask("admin", "ws-admin", read)).toMatchObject({
		status: "refused",
		message: expect.stringContaining("switched off"),
	});
	expect(gateway).toHaveBeenCalledTimes(3);
});
