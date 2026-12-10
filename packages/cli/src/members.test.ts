import { describe, expect, test } from "bun:test";
import { runMembersCommand } from "./members";
import type { NativeToolContext } from "./work";

const ORG = "22222222-2222-4222-8222-222222222222";
const MEMBER = "11111111-1111-4111-8111-111111111111";
const ENDPOINTS: Record<string, string> = {
	list_members: "members/listMembers",
	get_member: "members/getMember",
	list_roles: "members/listRoles",
	list_capability_scopes: "members/listCapabilityScopes",
	list_permissions: "members/listPermissions",
};
const member = {
	id: MEMBER,
	organizationId: ORG,
	descopeUserId: "U1",
	email: "ada@orchard.test",
	name: "Ada",
	avatarUrl: null,
	role: "admin",
	kind: "human",
	customPermissions: null,
	status: "active",
	invitedAt: null,
	invitedBy: null,
	inviteAcceptedAt: null,
	lastActiveAt: null,
	createdAt: null,
	updatedAt: null,
};

function fixture(
	verb: string[],
	handler: (tool: string) => unknown,
	opts: { denied?: Record<string, unknown>; limit?: number } = {},
) {
	const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
	const freshness = {
		source: "orpc",
		sourceRef: "members",
		sourceHash: "h",
		syncedAt: "2026-12-10T12:00:00.000Z",
	};
	let current = "";
	const client = {
		getTimeoutMs: () => 10000,
		callToolWithDestructiveApproval: async () => {
			throw new Error("Unexpected approval");
		},
		callTool: async (name: string, input: Record<string, unknown>) => {
			calls.push({ name, input });
			const descriptor = (endpoint: string) => ({
				name: `tedix__${endpoint}`,
				endpoint,
				toolRowId: `row-${endpoint}`,
				eligible: true,
				authorized: true,
				schemaFreshness: freshness,
			});
			if (name === "get_info")
				return {
					nativeContext: {
						version: 1,
						surface: "mcp-gateway",
						appId: "app",
						appSlug: "tedix",
						organizationId: ORG,
						actor: { authType: "apiKey" },
						nativeTransportAvailable: true,
					},
					nativeCatalog: {
						status: "usable",
						search: descriptor("catalog/search"),
						describe: descriptor("catalog/describe"),
					},
				};
			if (name === "configured_search" || name === "tedix__catalog/search") {
				current = String(input.query);
				return {
					results: [
						{
							callable: `members.${current}`,
							native: descriptor(ENDPOINTS[current]!),
							outputSchema: { type: "object" },
							...(opts.denied ? opts.denied : { authorized: true }),
						},
					],
				};
			}
			if (name === "configured_describe" || name === "tedix__catalog/describe")
				return {
					callable: input.callable,
					authorized: true,
					native: descriptor(ENDPOINTS[current]!),
					schemaFreshness: freshness,
					parameters: {
						type: "object",
						required: ["organizationId"],
						properties: {
							organizationId: { type: "string" },
							limit: { type: "number" },
							offset: { type: "number" },
							memberId: { type: "string" },
						},
					},
					outputSchema: { type: "object" },
				};
			if (name.startsWith("tedix__")) return handler(current);
			throw new Error(`Unexpected tool ${name}`);
		},
	} as NativeToolContext["client"];
	return {
		calls,
		ctx: {
			client,
			json: true,
			positionals: verb,
			workspace: "fixture",
			mcpUrl: "https://mcp.tedix.test/mcp",
			...(opts.limit ? { limit: opts.limit } : {}),
		},
	};
}

async function capture<T>(run: () => Promise<T>) {
	const out: string[] = [];
	const err: string[] = [];
	const prior = { log: console.log, error: console.error };
	console.log = (text: string) => out.push(text);
	console.error = (text: string) => err.push(text);
	try {
		return { code: await run(), out, err };
	} finally {
		Object.assign(console, prior);
	}
}

const page = {
	data: [member],
	pagination: { limit: 100, offset: 0, total: 1, hasMore: false },
};

describe("tedix members", () => {
	test("list --json sends the gateway's organization and prints the page", async () => {
		const { ctx, calls } = fixture(["list"], () => page, { limit: 25 });
		const result = await capture(() => runMembersCommand(ctx));
		expect(result.code).toBe(0);
		expect(JSON.parse(result.out[0]!).data[0].email).toBe("ada@orchard.test");
		expect(calls.at(-1)).toMatchObject({
			name: "tedix__members/listMembers",
			input: { organizationId: ORG, limit: 25 },
		});
	});
	test("get reads one member, roles and scopes read their lists", async () => {
		const get = fixture(["get", MEMBER], () => ({ data: member }));
		const got = await capture(() => runMembersCommand(get.ctx));
		expect(got.code).toBe(0);
		expect(get.calls.at(-1)?.input).toEqual({
			organizationId: ORG,
			memberId: MEMBER,
		});
		const roles = await capture(() =>
			runMembersCommand(
				fixture(["roles"], () => ({
					data: [
						{
							role: "viewer",
							label: "Viewer",
							description: "Reads",
							responsibility: "None",
							permissions: [],
						},
					],
				})).ctx,
			),
		);
		expect(JSON.parse(roles.out[0]!).data[0].role).toBe("viewer");
		const scopes = await capture(() =>
			runMembersCommand(
				fixture(["scopes"], () => ({
					data: [
						{
							scope: "mcp:settings",
							label: "Settings",
							description: "Org settings",
							humanOnly: true,
						},
					],
				})).ctx,
			),
		);
		expect(JSON.parse(scopes.out[0]!).data[0].humanOnly).toBe(true);
	});
	test("a login without the scope gets a clear refusal and no data call", async () => {
		const { ctx, calls } = fixture(["list"], () => page, {
			denied: {
				authorized: false,
				requiredScopes: ["mcp:settings"],
				missingScopes: ["mcp:settings"],
			},
		});
		const result = await capture(() => runMembersCommand(ctx));
		expect(result.code).toBe(2);
		expect(result.out).toEqual([]);
		const text = result.err.join("\n");
		expect(text).toContain(
			"Permission denied: tedix members list needs mcp:settings",
		);
		expect(text).toContain("tedix login --workspace fixture");
		expect(
			calls.some((call) => call.name === "tedix__members/listMembers"),
		).toBe(false);
	});
	test("permissions prints the grantable list as a table and as JSON", async () => {
		const permissions = {
			data: [
				{
					permission: "billing:read",
					label: "View billing",
					description: "See invoices",
					group: "Billing",
				},
			],
		};
		const json = fixture(["permissions"], () => permissions);
		const asJson = await capture(() => runMembersCommand(json.ctx));
		expect(asJson.code).toBe(0);
		expect(JSON.parse(asJson.out[0]!)).toEqual(permissions);
		expect(json.calls.at(-1)).toMatchObject({
			name: "tedix__members/listPermissions",
			input: { organizationId: ORG },
		});
		const table = fixture(["permissions"], () => permissions);
		const asTable = await capture(() =>
			runMembersCommand({ ...table.ctx, json: false }),
		);
		expect(asTable.out).toEqual([
			"billing:read  View billing  (Billing)",
			"  See invoices",
		]);
	});
	test("permissions without mcp:settings.read is refused with the needed scope", async () => {
		const { ctx, calls } = fixture(["permissions"], () => ({ data: [] }), {
			denied: {
				authorized: false,
				requiredScopes: ["mcp:settings.read"],
				missingScopes: ["mcp:settings.read"],
			},
		});
		const result = await capture(() => runMembersCommand(ctx));
		expect(result.code).toBe(2);
		expect(result.out).toEqual([]);
		expect(result.err.join("\n")).toContain(
			"Permission denied: tedix members permissions needs",
		);
		expect(
			calls.some((call) => call.name === "tedix__members/listPermissions"),
		).toBe(false);
	});
	test("a server-side 403 is reported as permission denied", async () => {
		const { ctx } = fixture(["list"], () => {
			throw Object.assign(new Error("Forbidden"), { status: 403 });
		});
		const result = await capture(() => runMembersCommand(ctx));
		expect(result.code).toBe(2);
		expect(result.err.join("\n")).toContain("Permission denied");
	});
	test("rejects an unknown verb and a bad member ID", async () => {
		for (const verb of [["invite"], ["get"], ["get", "nope"]]) {
			const { ctx, calls } = fixture(verb, () => page);
			const result = await capture(() => runMembersCommand(ctx));
			expect(result.code).toBe(2);
			expect(calls).toEqual([]);
		}
	});
});
