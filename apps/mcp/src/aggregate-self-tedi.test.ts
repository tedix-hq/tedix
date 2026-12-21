import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveDefaultCallableTedis } from "./aggregate-default-tedis";
import { withSelfTediSkills } from "./aggregate-self-tedi";
import {
	PRE_TOOL_DEADLINE_MS,
	requestPhaseTimings,
	withPreToolDeadline,
} from "./mcp/phase-timings";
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
			expect(await withSelfTediSkills(args)).toEqual(args.entries);
		expect(get).not.toHaveBeenCalled();
	});

	it("keeps the configured entries when the self lookup rejects", async () => {
		const args = input();
		get.mockRejectedValueOnce(new Error("Tedi not found"));

		await expect(withSelfTediSkills(args)).resolves.toEqual(args.entries);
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
				expect(withSelfTediSkills(args)).resolves.toEqual(args.entries),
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
			expect(await search()).toEqual(args.entries);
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
			expect(await search()).toEqual(args.entries);
		} finally {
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
			expect(first.entries).toEqual(args.entries);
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

it("looks up default mounts as the signed-in caller and rejects foreign or uncalled rows", async () => {
	const personal = {
		slug: "mira-lindqvist",
		id: "tedi-mira",
		organizationId: "org-example",
		scope: "personal" as const,
		runtimeKind: "agent" as const,
	};
	listCallableBySlugs.mockResolvedValueOnce({
		data: [
			{ ...personal, organizationId: "org-other" },
			{ ...personal, slug: "uncalled", id: "tedi-uncalled" },
		],
	});
	const entries = await resolveDefaultCallableTedis({
		...input(),
		caller: {
			authType: "oauth",
			userId: "user-other",
			organizationId: personal.organizationId,
		},
		calledNamespaces: new Set(["mira_lindqvist"]),
		tools: [],
		mcpConfig: null,
	});
	expect(listCallableBySlugs).toHaveBeenCalledWith(
		expect.objectContaining({ callerUserId: "user-other" }),
	);
	expect(entries).toEqual([]);
});
