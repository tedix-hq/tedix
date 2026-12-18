import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveDefaultCallableTedis } from "./aggregate-default-tedis";
import { withSelfTediSkills } from "./aggregate-self-tedi";
import { directlyCalledCodeModeNamespaces } from "./mcp/code-mode-namespaces";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";

const { get, listCallableBySlugs, getApiClient } = vi.hoisted(() => {
	const get = vi.fn();
	const listCallableBySlugs = vi.fn();
	return {
		get,
		listCallableBySlugs,
		getApiClient: vi.fn(() => ({ tedis: { get, listCallableBySlugs } })),
	};
});
vi.mock("./lib/api-client", () => ({ getApiClient }));

const tedi = {
	id: "tedi-research",
	slug: "research",
	organizationId: "org-example",
	status: "active",
	runtimeState: "active",
};
const input = () => ({
	entries: [{ slug: "peer" }],
	caller: {
		authType: "tedi" as const,
		tediId: tedi.id,
		organizationId: tedi.organizationId,
	},
	organizationId: tedi.organizationId,
	env: {
		API_SERVICE: {},
		MCP_URL: "https://mcp.example.test",
	} as CloudflareEnv,
});

beforeEach(() => {
	vi.clearAllMocks();
	get.mockResolvedValue(tedi);
});

describe("self skill namespace", () => {
	it("does not add tools to a non-aggregate app or another organization", async () => {
		for (const args of [
			{ ...input(), entries: undefined },
			{ ...input(), organizationId: "org-other" },
		])
			expect(await withSelfTediSkills(args)).toBe(args.entries);
		expect(get).not.toHaveBeenCalled();
	});

	it("keeps the configured entries when the self lookup rejects", async () => {
		const args = input();
		get.mockRejectedValueOnce(new Error("Tedi not found"));

		await expect(withSelfTediSkills(args)).resolves.toBe(args.entries);
	});

	it("keeps the configured entries when the self lookup exceeds its budget", async () => {
		vi.useFakeTimers();
		try {
			const args = input();
			get.mockReturnValueOnce(new Promise(() => {}));

			await Promise.all([
				expect(withSelfTediSkills(args)).resolves.toBe(args.entries),
				vi.advanceTimersByTimeAsync(UPSTREAM_ATTEMPT_TIMEOUT_MS),
			]);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("tedis callable by default", () => {
	const personal = {
		slug: "mira-lindqvist",
		id: "tedi-mira",
		organizationId: "org-example",
		scope: "personal" as const,
		runtimeKind: "agent" as const,
	};
	const owner = {
		authType: "oauth" as const,
		userId: "user-mira",
		organizationId: "org-example",
	};
	const resolve = (
		change: Partial<Parameters<typeof resolveDefaultCallableTedis>[0]> = {},
	) =>
		resolveDefaultCallableTedis({
			entries: [{ slug: "cto" }],
			caller: owner,
			organizationId: "org-example",
			env: {
				API_SERVICE: {},
				MCP_URL: "https://mcp.example.test",
			} as CloudflareEnv,
			calledNamespaces: directlyCalledCodeModeNamespaces(
				'async () => mira_lindqvist.run_tedi_turn({ text: "hi" })',
			),
			tools: [],
			mcpConfig: { aggregateApps: [{ slug: "cms" }] },
			...change,
		});

	beforeEach(() => {
		// The API applies the ownership rule; it answers by the caller it is told.
		listCallableBySlugs.mockImplementation(
			async (input: { callerUserId?: string }) => ({
				data: input.callerUserId === owner.userId ? [personal] : [],
			}),
		);
	});

	it("does not tell the API another member is the owner", async () => {
		expect(
			await resolve({ caller: { ...owner, userId: "user-other" } }),
		).toEqual([]);
		expect(listCallableBySlugs).toHaveBeenCalledWith(
			expect.objectContaining({ callerUserId: "user-other" }),
		);
	});

	it("drops rows of another organization and names the program did not call", async () => {
		listCallableBySlugs.mockResolvedValue({
			data: [
				{ ...personal, organizationId: "org-other" },
				{ ...personal, slug: "uncalled", id: "tedi-uncalled" },
			],
		});
		expect(await resolve()).toEqual([]);
	});
});
