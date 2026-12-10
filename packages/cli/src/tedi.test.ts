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
});
