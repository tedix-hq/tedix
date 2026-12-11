import { describe, expect, test, spyOn, afterEach } from "bun:test";
import type { CommandContext } from "./commands";
import type { TedixHomeClient } from "./home-client";
import type { AuthResolution, CliOptions } from "./shared";
import { runTediCommand } from "./tedi";

afterEach(() => {
	timeoutSpy?.mockRestore();
	timeoutSpy = undefined;
});
let timeoutSpy: ReturnType<typeof spyOn> | undefined;

function makeOptions(): CliOptions {
	return {
		conversationId: "home:cli:test",
		follow: false,
		includeArchived: false,
		json: true,
		noColor: true,
		poll: false,
		pollIntervalMs: 1,
		pollTimeoutMs: 1_000,
		repoContext: false,
		requireCodeProof: false,
		requireWorkstation: false,
		url: "https://tedix-unified.mcp.tedix.dev/mcp",
	};
}

function makeContext(input: {
	onRunCode: (source: string) => Promise<unknown>;
	onSend: (content: string) => Promise<void>;
	onCallOptions?: (options: {
		retryable?: boolean;
		signal?: AbortSignal;
	}) => void;
}): CommandContext {
	return {
		client: {
			runCode: input.onRunCode,
			callTool: async (
				name: string,
				args: { code: string },
				options: { retryable?: boolean; signal?: AbortSignal },
			) => {
				expect(name).toBe("code");
				input.onCallOptions?.(options);
				return input.onRunCode(args.code);
			},
		} as unknown as TedixHomeClient,
		color: { enabled: false },
		conversationId: "home:cli:test",
		follow: false,
		includeArchived: false,
		json: true,
		ops: {
			childEvidence: async () => ({}),
			childTree: async () => ({}),
			inspect: async () => ({}) as never,
			send: async (content) => {
				await input.onSend(content);
				return {
					assistantText: "queued",
					homeRunId: "home-run-1",
					status: "completed",
				};
			},
		},
		pollIntervalMs: 1,
	};
}

describe("direct worker routing", () => {
	test("rejects an unselected worker before reading tokens or dispatching to its host", async () => {
		let tokensRead = false;
		const auth = {
			headers: {},
			source: "test",
			oauthProvider: {
				tokens: async () => {
					tokensRead = true;
					return undefined;
				},
			},
		} as unknown as AuthResolution;
		const ctx = makeContext({
			onRunCode: async () => null,
			onSend: async () => {
				throw new Error("unexpected send");
			},
		});
		await expect(
			runTediCommand("customer-worker executions", ctx, makeOptions(), auth),
		).rejects.toThrow("Tedi not found in the selected organization");
		expect(tokensRead).toBe(false);
	});

	test("lists the selected tedi's ended run in text and JSON", async () => {
		const tediId = "c50b6eb2-97c3-4f69-91a5-dcff1b1b296b";
		const workItemId = "97a88307-633a-4f33-a66b-5ed94199164d";
		const at = "2026-12-11T09:00:00Z";
		const listing = {
			listedAt: at,
			windowDays: 30,
			runs: [
				{
					workItemId,
					title: "Review the plan",
					executor: "example-agent",
					tediId,
					projectId: null,
					state: "ended",
					outcome: "cancelled",
					createdAt: at,
					attemptId: "00bcc456-22f8-41af-a0a5-04c317f0ad43",
					attempts: 1,
					startedAt: at,
					endedAt: at,
					summary: null,
					lastStep: { seq: 1, at, kind: "tool", text: "Read the plan" },
					minutesSinceLastStep: 0,
					pendingFollowUps: 0,
					reason: { code: "stopped", detail: "Stopped by the owner" },
					unknown: null,
				},
			],
		};
		const ctx = makeContext({
			onRunCode: async (source) => {
				if (source.includes("tedis.list_tedis")) {
					expect(source).toContain('const target = "example-tedi"');
					return { result: tediId };
				}
				expect(source).toContain(
					`work.list_agent_runs(${JSON.stringify({ tediId, state: "all" })})`,
				);
				return { result: JSON.stringify(listing) };
			},
			onSend: async () => {
				throw new Error("unexpected send");
			},
		});
		const auth: AuthResolution = { headers: {}, source: "test" };
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			const options = makeOptions();
			expect(
				await runTediCommand("example-tedi runs", ctx, options, auth),
			).toBe(0);
			expect(JSON.parse(log.mock.calls[0]![0])).toEqual(listing);
			log.mockClear();
			expect(
				await runTediCommand(
					"example-tedi runs",
					ctx,
					{ ...options, json: false },
					auth,
				),
			).toBe(0);
			expect(log.mock.calls.flat()).toEqual([
				`${workItemId}  ended  Review the plan`,
				"  Newest step: Read the plan",
				"  Outcome: cancelled",
				"  Reason: Stopped by the owner",
			]);
		} finally {
			log.mockRestore();
		}
	});
});
