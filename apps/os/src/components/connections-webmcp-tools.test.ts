// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import { buildConnectionsWebMcpTools } from "./connections-webmcp-tools";
import type { ConnectionInventory } from "@tedix/api-contract/schemas/connection-inventory";
const inventory: ConnectionInventory = {
	organizationId: "org",
	scope: "organization",
	observedAt: "2026-08-28T00:00:00Z",
	rows: [],
	total: 0,
	hasMore: false,
	verificationComplete: false,
	referencesComplete: true,
	issues: [{ source: "credentials", message: "Verification unavailable" }],
};
const initechInventory: ConnectionInventory = {
	...inventory,
	verificationComplete: true,
	rows: [
		{
			provider: {
				appId: "initech",
				name: "Initech",
				description: null,
				enabled: true,
				availableScopes: [],
				logoUrl: null,
				connectionType: "api_key",
				registrationMode: null,
				accountMode: "single",
				availableAccountModes: ["single"],
				tokenScope: "tenant",
				supportedScopes: ["tenant"],
				recommendedScope: "tenant",
				referencedByOrg: true,
			},
			scope: "tenant",
			accountState: "present",
			accountLabel: null,
			capabilities: [],
			connection: null,
			references: [{ appId: "app", appSlug: "initech-globex", source: "app" }],
			referencesComplete: true,
			access: "not_evaluated",
			health: "not_checked",
		},
	],
	total: 1,
	issues: [],
};

const restrictedInventory: ConnectionInventory = {
	...initechInventory,
	verificationComplete: false,
	rows: initechInventory.rows.map((row) => ({
		...row,
		accountState: "restricted" as const,
		connection: null,
	})),
	issues: [{ source: "credentials", message: "Verification unavailable" }],
};
describe("connections WebMCP", () => {
	it("pins the scope and never returns credential fields", async () => {
		const read = vi
			.fn()
			.mockResolvedValue({ ...inventory, accessToken: "never-return" });
		const tool = buildConnectionsWebMcpTools({
			scope: "organization",
			read,
		})[0]!;
		const signal = new AbortController().signal;
		const result = await tool.execute({}, { signal });
		expect(read).toHaveBeenCalledWith(
			{ scope: "organization", q: "", status: "all", limit: 50, offset: 0 },
			{ signal },
		);
		expect(result.structuredContent).toMatchObject({
			verificationComplete: false,
		});
		expect(JSON.stringify(result)).not.toContain("never-return");
	});
	it.each([
		{ scope: "personal" },
		{ organizationId: "another" },
		{ confirm: true },
		{ limit: 101 },
		{ offset: -1 },
	])("rejects injected authority or unbounded reads %#", async (input) => {
		const read = vi.fn();
		const result = await buildConnectionsWebMcpTools({
			scope: "organization",
			read,
		})[0]!.execute(input);
		expect(result.isError).toBe(true);
		expect(read).not.toHaveBeenCalled();
	});
	it("can prepare recovery connect but not disconnect for a restricted account", async () => {
		const prepare = vi.fn().mockReturnValue(true);
		const tools = buildConnectionsWebMcpTools({
			scope: "organization",
			read: vi.fn().mockResolvedValue(restrictedInventory),
			prepare,
		});
		const connect = tools.find(
			(candidate) => candidate.name === "prepare_connect_connection",
		)!;
		const disconnect = tools.find(
			(candidate) => candidate.name === "prepare_disconnect_connection",
		)!;
		expect(
			(await connect.execute({ providerId: "initech" })).structuredContent,
		).toMatchObject({
			status: "awaiting_human_confirmation",
			changed: false,
		});
		expect(prepare).toHaveBeenCalledWith(
			"connect",
			restrictedInventory.rows[0],
		);
		prepare.mockClear();
		expect((await disconnect.execute({ providerId: "initech" })).isError).toBe(
			true,
		);
		expect(prepare).not.toHaveBeenCalled();
	});
});
