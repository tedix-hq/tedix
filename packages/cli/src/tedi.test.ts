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
					chatId: null,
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

test("lists the selected tedi's next run and paused schedules in text and JSON", async () => {
	const tediId = "c50b6eb2-97c3-4f69-91a5-dcff1b1b296b";
	const nextRunAt = "2026-12-12T09:00:00Z";
	const ctx = makeContext({
		onRunCode: async (source) => {
			if (source.includes("tedis.list_tedis")) {
				expect(source).toContain('const target = "example-tedi"');
				return { result: tediId };
			}
			expect(source).toContain(
				'tedis.list_schedules({"tediId":"' + tediId + '"',
			);
			return {
				result: {
					schedules: [
						{
							id: "runtime-job",
							callback: "onCronFire",
							name: "Daily review",
							kind: "cron",
							expr: "0 9 * * *",
							everyMs: null,
							nextRunAt,
							message: null,
							sessionTarget: null,
						},
					],
					skillSchedules: [
						{
							id: "skill-schedule",
							organizationId: "example-org",
							tediId,
							skillId: "weekly-summary",
							cron: "0 10 * * 1",
							enabled: false,
							nextFireAt: nextRunAt,
							params: {},
						},
					],
				},
			};
		},
		onSend: async () => {
			throw new Error("unexpected send");
		},
	});
	const auth: AuthResolution = { headers: {}, source: "test" };
	const output = spyOn(console, "log").mockImplementation(() => {});
	try {
		const options = makeOptions();
		expect(
			await runTediCommand(
				"example-tedi schedules",
				ctx,
				{ ...options, json: false },
				auth,
			),
		).toBe(0);
		expect(output.mock.calls.flat()).toEqual([
			"Schedule\tTiming\tNext run (UTC)\tStatus",
			`Daily review\t0 9 * * *\t${nextRunAt}\tscheduled`,
			"weekly-summary\t0 10 * * 1\t—\tpaused",
		]);
		expect(
			await runTediCommand("example-tedi schedules", ctx, options, auth),
		).toBe(0);
		expect(JSON.parse(output.mock.lastCall![0]).schedules).toMatchObject([
			{ id: "runtime-job", cron: "0 9 * * *", nextRunAt, paused: false },
			{
				id: "skill-schedule",
				cron: "0 10 * * 1",
				nextRunAt: null,
				paused: true,
			},
		]);
	} finally {
		output.mockRestore();
	}
});

test("lists note summaries and reads named notes in text and JSON", async () => {
	const tediId = "22abd514-0025-4067-a019-0051d2271be0";
	const summary = { name: "deploy-steps", description: "Release checklist" };
	const note = {
		...summary,
		content: "# Deploy\n\nRun the checks.",
		version: 1,
		updatedAt: "2026-12-11T00:00:00Z",
	};
	const ctx = makeContext({
		onRunCode: async (source) => {
			if (source.includes("tedis.list_tedis")) return { result: tediId };
			if (source.includes("tedi.read_core")) {
				expect(source).toContain(
					JSON.stringify({ tediId, _fields: ["notes"] }),
				);
				return { result: { notes: [summary] } };
			}
			expect(source).toContain(
				`tedi.read_note(${JSON.stringify({ tediId, name: note.name })})`,
			);
			return { result: note };
		},
		onSend: async () => {
			throw new Error("unexpected send");
		},
	});
	const auth = { headers: {}, source: "test" } as AuthResolution;
	const output = spyOn(console, "log").mockImplementation(() => {});
	try {
		for (const [args, json, expected] of [
			["notes", false, "deploy-steps\tRelease checklist"],
			["notes", true, JSON.stringify([summary])],
			["notes deploy-steps", false, note.content],
			["notes deploy-steps", true, JSON.stringify(note)],
		] as const) {
			expect(
				await runTediCommand(
					`worker ${args}`,
					ctx,
					{ ...makeOptions(), json },
					auth,
				),
			).toBe(0);
			expect(output).toHaveBeenLastCalledWith(expected);
		}
	} finally {
		output.mockRestore();
	}
});
