import { describe, expect, it, vi } from "vite-plus/test";
import { extractCredentialBoundCallables } from "../src/runtime-credential-bound";
import { truncate, truncatePayload } from "../src/runtime-result-retention";
import {
	createRuntimeSyncHost,
	ensureSynced,
	serversToSync,
} from "../src/runtime-sync";

describe("runtime result truncation", () => {
	it("preserves an undefined payload", () => {
		expect(truncatePayload(undefined, 5)).toBeUndefined();
	});

	it("respects limits too small for the truncation marker", () => {
		const text = "A long MCP tool result";
		expect(truncate(text, 5)).toBe("A lon");
		expect(truncate(text, 0)).toBe("");
		expect(truncate(text, 16)).toBe("A\n...(truncated)");
	});
});

describe("extractCredentialBoundCallables", () => {
	it("returns only callables authorized for the resolved credential", () => {
		expect(
			extractCredentialBoundCallables({
				results: [
					{
						callable: "work.review_work_item_evidence",
						authorized: false,
						missingScopes: ["mcp:work.admin"],
					},
					{ callable: "work.complete_work_item", authorized: true },
				],
			}),
		).toEqual(["work.complete_work_item"]);
	});
});

it("logs one structured sync failure timed independently of other servers", async () => {
	vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
	try {
		const warn = vi.fn();
		const slowServer = {
			serverId: "slow",
			url: "https://slow.example/mcp",
			transport: "streamable-http" as const,
		};
		const host = createRuntimeSyncHost(
			{
				listConnections: () => [],
				connectStatelessSnapshot: vi.fn(),
				async connect(serverId) {
					if (serverId === "failed") {
						await new Promise((resolve) => setTimeout(resolve, 10));
						throw new DOMException("Aborted", "TimeoutError");
					}
					await new Promise((resolve) => setTimeout(resolve, 30));
					return { ...slowServer, connectedAt: new Date().toISOString() };
				},
			},
			{
				connectTimeoutMs: 100,
				platform: {
					listServers: async () => [
						{
							...slowServer,
							serverId: "failed",
							url: "https://failed.example/mcp",
						},
						slowServer,
					],
					resolveCredentials: vi.fn(),
				},
			},
			{ warn },
		);

		const sync = ensureSynced(host);
		await vi.advanceTimersByTimeAsync(30);
		await sync;

		expect(warn.mock.calls).toEqual([
			[
				{
					event: "mcp_client.sync_connect_failed",
					serverId: "failed",
					elapsedMs: 10,
					connectTimeoutMs: 100,
					errorName: "TimeoutError",
				},
			],
		]);
	} finally {
		vi.useRealTimers();
	}
});

it("retries a cold server-list read that used the whole connect budget, not a slow connect", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	try {
		const server = {
			serverId: "alpha",
			url: "https://alpha.example/mcp",
			transport: "streamable-http" as const,
		};
		const timeout = (ms: number) =>
			new Promise<never>((_, reject) =>
				setTimeout(
					() => reject(new DOMException("Aborted", "TimeoutError")),
					ms,
				),
			);
		const syncWith = (
			listServers: () => Promise<(typeof server)[]>,
			connect: () => Promise<never>,
		) =>
			createRuntimeSyncHost(
				{
					listConnections: () => [],
					connectStatelessSnapshot: vi.fn(),
					connect,
				},
				{
					connectTimeoutMs: 100,
					coldSyncRetryDelayMs: 1,
					platform: { listServers, resolveCredentials: vi.fn() },
				},
				{ warn: vi.fn() },
			);

		const listServers = vi
			.fn()
			.mockImplementationOnce(() => timeout(150))
			.mockResolvedValue([server]);
		const connected = { ...server, connectedAt: "now" };
		const listHost = syncWith(listServers, async () => connected as never);
		const listed = ensureSynced(listHost);
		await vi.advanceTimersByTimeAsync(200);
		await listed;
		expect(listServers).toHaveBeenCalledTimes(2);
		expect(listHost.lastSyncAt).toBeGreaterThan(0);

		// A slow assignment read doesn't spend the server's connect budget.
		// Tool access during recovery must join the retry, not enter backoff.
		const delayedList = vi.fn(async () => {
			await new Promise((resolve) => setTimeout(resolve, 120));
			return [server];
		});
		const transient = vi
			.fn()
			.mockRejectedValueOnce(new Error("probe closed"))
			.mockResolvedValue(connected);
		const recovering = syncWith(delayedList, transient);
		const first = ensureSynced(recovering);
		const earlyJoin = ensureSynced(recovering);
		await vi.advanceTimersByTimeAsync(122);
		const retryJoin = ensureSynced(recovering);
		await vi.advanceTimersByTimeAsync(125);
		await Promise.all([first, earlyJoin, retryJoin]);
		expect(transient).toHaveBeenCalledTimes(2);

		const slowList = vi.fn().mockResolvedValue([server]);
		const connectHost = syncWith(slowList, () => timeout(150));
		const connecting = ensureSynced(connectHost);
		const failure = expect(connecting).rejects.toThrow("timed out");
		await vi.advanceTimersByTimeAsync(200);
		await failure;
		expect(slowList).toHaveBeenCalledTimes(1);
	} finally {
		vi.useRealTimers();
	}
});

it("syncs the tedix admin app directly only when no unified gateway aggregates it", () => {
	const server = (serverId: string) => ({
		serverId,
		url: `https://${serverId}.example/mcp`,
		transport: "streamable-http" as const,
	});
	expect(
		serversToSync([server("tedix"), server("tedix-unified"), server("crm")]),
	).toEqual([server("tedix-unified"), server("crm")]);
	expect(serversToSync([server("tedix"), server("crm")])).toEqual([
		server("tedix"),
		server("crm"),
	]);
});
