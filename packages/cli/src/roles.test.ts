import { describe, expect, test } from "bun:test";
import { runRolesCommand } from "./roles";
import type { NativeToolContext } from "./work";

const ENDPOINTS: Record<string, [string, string]> = {
	list_role_templates: ["roleTemplates/list", "list"],
	copy_platform_role_template: ["roleTemplates/copyPlatform", "copy"],
	apply_role_template: ["roleTemplates/apply", "apply"],
};
const TEDI = "33333333-3333-4333-8333-333333333333";
const PLATFORM_CMO = {
	id: "11111111-1111-4111-8111-111111111111",
	orgId: null,
	key: "cmo",
	name: "Chief Marketing Officer",
	description: null,
	persona: "p",
	standingObjectives: [],
	tags: [],
	capabilityProfile: "standard",
	cronTemplateNames: [],
	metadata: null,
	createdAt: "2026-12-01T00:00:00.000Z",
	updatedAt: null,
	archivedAt: null,
};
const ORG_CMO = {
	...PLATFORM_CMO,
	id: "22222222-2222-4222-8222-222222222222",
	orgId: "fictional-orchard",
};

function fixture(
	verb: string[],
	rows: unknown[],
	extra: Partial<{ yes: boolean; confirm: () => Promise<boolean> }> = {},
) {
	const writes: Array<{ tool: string; input: Record<string, unknown> }> = [];
	const freshness = {
		source: "orpc",
		sourceRef: "roleTemplates",
		sourceHash: "h",
		syncedAt: "2026-12-10T12:00:00.000Z",
	};
	let current = "";
	const descriptor = (name: string) => ({
		name,
		endpoint: `catalog/${name.replace("configured_", "")}`,
		toolRowId: name,
		eligible: true,
		authorized: true,
		schemaFreshness: freshness,
	});
	const native = () => ({
		...descriptor(`tedix__${ENDPOINTS[current]![1]}`),
		endpoint: ENDPOINTS[current]![0],
	});
	const client = {
		getTimeoutMs: () => 10000,
		callToolWithDestructiveApproval: async () => {
			throw new Error("Unexpected approval");
		},
		callTool: async (name: string, input: Record<string, unknown>) => {
			if (name === "get_info")
				return {
					nativeContext: {
						version: 1,
						surface: "mcp-gateway",
						appId: "app",
						appSlug: "tedix",
						organizationId: "fictional-orchard",
						actor: { authType: "apiKey" },
						nativeTransportAvailable: true,
					},
					nativeCatalog: {
						status: "usable",
						search: descriptor("configured_search"),
						describe: descriptor("configured_describe"),
					},
				};
			if (name === "configured_search" || name === "configured_describe") {
				current =
					Object.keys(ENDPOINTS).find((key) =>
						JSON.stringify(input).includes(key),
					) ?? current;
				const row = {
					callable: `tedis.${current}`,
					authorized: true,
					native: native(),
					schemaFreshness: freshness,
					parameters: { type: "object" },
					outputSchema: { type: "object" },
				};
				return name === "configured_search" ? { results: [row] } : row;
			}
			if (current === "list_role_templates")
				return { data: rows, pagination: { hasMore: false } };
			writes.push({ tool: current, input });
			return current === "copy_platform_role_template"
				? { ...PLATFORM_CMO, id: "55555555-5555-4555-8555-555555555555" }
				: {
						templateId: ORG_CMO.id,
						templateKey: "cmo",
						tediId: TEDI,
						personaSet: true,
						requestedCapabilityProfile: "standard",
						capabilityProfileChange:
							"not_applied_role_does_not_grant_authority",
						careerStage: "shadow",
						tagsAdded: ["marketing"],
						tagsAfter: ["marketing"],
						objectivesCreated: ["Weekly report"],
						objectivesUpdated: [],
						objectivesSkipped: [],
						assignmentReconcile: "not_run_setting_tags_is_the_trigger",
					};
		},
	} as NativeToolContext["client"];
	return {
		writes,
		ctx: {
			client,
			json: false,
			positionals: verb,
			workspace: "fixture",
			mcpUrl: "https://mcp.tedix.test/mcp",
			...extra,
		},
	};
}

async function capture(run: () => Promise<number>) {
	const out: string[] = [];
	const err: string[] = [];
	const prior = { log: console.log, error: console.error };
	console.log = (text: string) => out.push(text);
	console.error = (text: string) => err.push(text);
	try {
		return { code: await run(), out: out.join("\n"), err: err.join("\n") };
	} finally {
		Object.assign(console, prior);
	}
}

describe("tedix roles", () => {
	test("list shows owner and archive state for each template", async () => {
		const { ctx } = fixture(
			["list"],
			[{ ...ORG_CMO, archivedAt: "2026-12-02 10:00:00" }, PLATFORM_CMO],
		);
		const result = await capture(() => runRolesCommand(ctx));
		expect(result.code).toBe(0);
		expect(result.out).toMatch(/cmo\s+org\s+archived/);
		expect(result.out).toMatch(/cmo\s+platform\s+active/);
	});
	test("a declined copy or apply writes nothing", async () => {
		for (const verb of [
			["copy", "cmo"],
			["apply", "cmo", TEDI],
		]) {
			const { ctx, writes } = fixture(verb, [PLATFORM_CMO], {
				confirm: async () => false,
			});
			const result = await capture(() => runRolesCommand(ctx));
			expect(result.code).toBe(1);
			expect(writes).toEqual([]);
		}
	});
	test("copy and apply require --yes when stdin is not a terminal", async () => {
		const stdin = process.stdin;
		const originalIsTTY = Object.getOwnPropertyDescriptor(stdin, "isTTY");
		Object.defineProperty(stdin, "isTTY", { configurable: true, value: false });
		try {
			for (const verb of [
				["copy", "cmo"],
				["apply", "cmo", TEDI],
			]) {
				const { ctx, writes } = fixture(verb, [PLATFORM_CMO]);
				const result = await capture(() => runRolesCommand(ctx));
				expect(result.code).toBe(2);
				expect(result.err).toContain("--yes");
				expect(writes).toEqual([]);
			}
		} finally {
			if (originalIsTTY) Object.defineProperty(stdin, "isTTY", originalIsTTY);
			else Reflect.deleteProperty(stdin, "isTTY");
		}
	});
	test("copy sends the platform template's ID, not an org row with the same key", async () => {
		const { ctx, writes } = fixture(["copy", "cmo"], [ORG_CMO, PLATFORM_CMO], {
			yes: true,
		});
		const result = await capture(() => runRolesCommand(ctx));
		expect(result.code).toBe(0);
		expect(writes).toEqual([
			{
				tool: "copy_platform_role_template",
				input: { sourceTemplateId: PLATFORM_CMO.id },
			},
		]);
	});
	test("apply by ID refuses a platform template the org template shadows", async () => {
		const { ctx, writes } = fixture(
			["apply", PLATFORM_CMO.id, TEDI],
			[ORG_CMO, PLATFORM_CMO],
			{ yes: true },
		);
		const result = await capture(() => runRolesCommand(ctx));
		expect(result.code).toBe(2);
		expect(writes).toEqual([]);
	});
	test("apply by org template ID sends its key and the target tedi ID", async () => {
		const { ctx, writes } = fixture(
			["apply", ORG_CMO.id, TEDI],
			[ORG_CMO, PLATFORM_CMO],
			{ yes: true },
		);
		const result = await capture(() => runRolesCommand(ctx));
		expect(result.code).toBe(0);
		expect(writes).toEqual([
			{
				tool: "apply_role_template",
				input: { tediId: TEDI, templateKey: "cmo" },
			},
		]);
	});
});
