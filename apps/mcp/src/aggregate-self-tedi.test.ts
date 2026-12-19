import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveDefaultCallableTedis } from "./aggregate-default-tedis";
import { withSelfTediSkills } from "./aggregate-self-tedi";
import {
	PRE_TOOL_DEADLINE_MS,
	requestPhaseTimings,
	withPreToolDeadline,
} from "./mcp/phase-timings";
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
			const args = {
				...input(),
				caller: { ...input().caller, tediId: "tedi-hung" },
			};
			get.mockReturnValueOnce(new Promise(() => {}));

			await Promise.all([
				expect(withSelfTediSkills(args)).resolves.toBe(args.entries),
				vi.advanceTimersByTimeAsync(UPSTREAM_ATTEMPT_TIMEOUT_MS),
			]);
			expect(get).toHaveBeenCalledWith(
				{ tediId: args.caller.tediId },
				{
					signal: expect.objectContaining({ aborted: true }),
				},
			);
			get.mockResolvedValueOnce({ ...tedi, id: args.caller.tediId });
			expect((await withSelfTediSkills(args))?.at(-1)?.slug).toBe(tedi.slug);
		} finally {
			vi.useRealTimers();
		}
	});

	it("lets a search finish on a cold miss and shares one refresh across stale searches", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn");
		const error = vi.spyOn(console, "error");
		try {
			const args = input();
			const row = { ...tedi, id: "tedi-search" };
			const pending: Promise<unknown>[] = [];
			const search = () =>
				withSelfTediSkills({
					...args,
					caller: { ...args.caller, tediId: row.id },
					ctx: {
						waitUntil: (task: Promise<unknown>) => pending.push(task),
					} as unknown as ExecutionContext,
					catalogReady: Promise.resolve(),
				});
			const cold = Promise.withResolvers<typeof row>();
			get.mockReturnValueOnce(cold.promise);
			expect(await search()).toBe(args.entries);
			cold.resolve(row);
			await Promise.all(pending);
			const warm = await search();
			expect(warm?.at(-1)).toMatchObject({
				slug: row.slug,
				selfSkillsOnly: true,
			});
			expect(get).toHaveBeenCalledOnce();

			await vi.advanceTimersByTimeAsync(30_000);
			const refresh = Promise.withResolvers<typeof row>();
			get.mockReturnValueOnce(refresh.promise);
			expect(await Promise.all([search(), search()])).toEqual([warm, warm]);
			expect(get).toHaveBeenCalledTimes(2);
			refresh.resolve({ ...row, status: "paused" });
			await Promise.all(pending);
			expect(await search()).toBe(args.entries);
			expect(warn).not.toHaveBeenCalled();
			expect(error).not.toHaveBeenCalled();
		} finally {
			error.mockRestore();
			warn.mockRestore();
			vi.useRealTimers();
		}
	});

	it("starts the tool before the pre-tool deadline while a cold self lookup waits, and reuses its late answer", async () => {
		vi.useFakeTimers();
		try {
			const args = {
				...input(),
				caller: { ...input().caller, tediId: "tedi-cold" },
			};
			const coldTedi = { ...tedi, id: "tedi-cold", slug: "cold" };
			// 19 Dec 2026: the lookup waited 2.4 s for a database connection,
			// after authentication and a 1.1 s cold aggregate surface read.
			get.mockImplementationOnce(
				() =>
					new Promise((resolve) => setTimeout(() => resolve(coldTedi), 2_400)),
			);
			const call = async () => {
				const pending: Promise<unknown>[] = [];
				const ctx = {
					waitUntil: (task: Promise<unknown>) => pending.push(task),
				} as unknown as ExecutionContext;
				let entries: unknown;
				const response = await withPreToolDeadline(
					ctx,
					async () => {
						// Authentication spent the first 1.5 s.
						await new Promise((resolve) => setTimeout(resolve, 1_500));
						const self = withSelfTediSkills({ ...args, ctx });
						await new Promise((resolve) => setTimeout(resolve, 1_100));
						entries = await self;
						return requestPhaseTimings(ctx).reachTool()
							? new Response("tool")
							: new Response("late", { status: 500 });
					},
					() => new Response("refused", { status: 503 }),
				);
				return { response, entries, pending };
			};

			const cold = call();
			await vi.advanceTimersByTimeAsync(PRE_TOOL_DEADLINE_MS);
			const first = await cold;
			expect(first.response.status).toBe(200);
			expect(first.entries).toBe(args.entries);
			await Promise.all(first.pending);

			const warmCall = call();
			await vi.advanceTimersByTimeAsync(2_600);
			const warm = await warmCall;
			expect(warm.response.status).toBe(200);
			expect(warm.entries).toEqual([
				...args.entries,
				expect.objectContaining({ slug: "cold", selfSkillsOnly: true }),
			]);
			expect(get).toHaveBeenCalledOnce();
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
