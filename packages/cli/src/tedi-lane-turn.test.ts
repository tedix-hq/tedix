import type { LaneObservation } from "./lane-telemetry";
import { expect, test } from "bun:test";
import { machineAttemptWorkspace } from "@tedix/api-contract/schemas/machine-grants";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTACT_LOST_EXIT } from "./agent-unavailable";
import { writeWorkspaceCredentials } from "./credential-store";
import {
	machineServingPath,
	machineToolsIdentity,
} from "./machine-tools-identity";
import { runSessionTurn } from "./runner-session";
import { RUNNERS_FILE } from "./supervise-runner-records";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	createRuntimeStepPoller,
	tediTurnObservationCode,
	addTediTurnUsage,
	tediTurnTelemetry,
} from "./tedi-lane-turn";

test("throttles event bursts and flushes older pages before returning", async () => {
	const events = Array.from({ length: 252 }, (_, index) => ({
		id: `event-${index + 1}`,
		kind: "tool.started",
		sequence: index + 1,
		name: `tool-${index + 1}`,
	}));
	let available = 1;
	let now = 0;
	const calls: (string | undefined)[] = [];
	const logged: unknown[] = [];
	const poll = createRuntimeStepPoller(
		async (before) => {
			calls.push(before);
			const end = before ? Number(before) : available;
			const start = Math.max(0, end - 100);
			return {
				events: events.slice(start, end).reverse(),
				nextBefore: start ? String(start) : null,
			};
		},
		(step) => {
			logged.push(step.name);
		},
		() => now,
	);

	await poll(false);
	available = 250;
	for (let event = 0; event < 250; event++) await poll(false);
	expect(calls).toEqual([undefined]);
	expect(logged).toEqual(["tool-1"]);

	now += 3_000;
	await poll(false);
	expect(calls).toEqual([undefined, undefined]);
	expect(logged).toContain("tool-250");
	expect(logged).not.toContain("tool-101");

	available = events.length;
	await poll(true);
	expect(calls).toEqual([undefined, undefined, undefined, "152", "52"]);
	expect(logged).toHaveLength(events.length);
	expect(new Set(logged)).toEqual(new Set(events.map((event) => event.name)));
});

// The lane drops a receipt its schema refuses without a word, and the Attempt
// then names the tedi instead of the model.
test("the lane receipt names the model and tokens of the tedi turn", async () => {
	const runId = "tedi-id:mcp:run";
	const conversationId = "cto:session";
	const served = { model: "gpt-6.1-sol", provider: "azure-openai" };
	const usage = {
		...served,
		inputTokens: 900,
		outputTokens: 80,
		reasoningTokens: 30,
		cacheReadTokens: 600,
		cacheWriteTokens: null,
	};
	const events: Record<string, object> = {
		"run.completed": { usage },
		"message.completed": { payload: { role: "assistant", content: "Done" } },
	};
	const cognitive = {
		list_cognitive_runtime_events: async ({ kind }: { kind: string }) => ({
			events: events[kind]
				? [{ kind, runId, conversationId, ...events[kind] }]
				: [],
		}),
	};
	const observe = new Function(
		"cognitive",
		`return (${tediTurnObservationCode("cognitive.list_cognitive_runtime_events", conversationId, runId)})()`,
	);
	const observed = await observe(cognitive);
	const turn = {
		startedAt: "2026-12-26T03:56:35.014Z",
		finishedAt: "2026-12-26T03:57:25.398Z",
		finalMessage: "Done",
	};
	expect(observed).toMatchObject({ status: "completed", text: "Done" });
	expect(
		LaneTelemetryInputSchema.parse(tediTurnTelemetry(observed, turn)),
	).toMatchObject({
		...served,
		finalMessage: "Done",
		usage: { input: 900, cached: 600, output: 80, reasoning: 30 },
	});
	// A follow-up turn reports only itself; the run keeps both.
	const first = tediTurnTelemetry(observed, turn) as LaneObservation;
	const second = tediTurnTelemetry(observed, turn) as LaneObservation;
	expect(addTediTurnUsage(first, second)?.usage).toEqual({
		input: 1800,
		cached: 1200,
		output: 160,
		reasoning: 60,
	});
	expect(addTediTurnUsage(first, first)?.usage?.input).toBe(900);

	events["run.completed"] = {};
	expect(tediTurnTelemetry(await observe(cognitive), turn)).toBeUndefined();
});

/**
 * The process a restarted runner starts, against a gateway that runs its
 * programs. The tedi's messages come back as they do while a turn works on a
 * long brief: cut off, however few are asked for.
 */
async function resumeTurn(cloud: {
	send: () => object;
	/** Throws for a read that fails; null while the turn runs. */
	read: (kind: string | undefined, checkoutOpen: boolean) => object | null;
}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "tedix-resume-")));
	const repo = join(root, "repo");
	mkdirSync(repo);
	const brief = join(root, "brief.txt");
	writeFileSync(brief, "The brief");
	const env = { ...process.env, TEDIX_CONFIG_DIR: root };
	const attemptId = "2ac306ac-8325-4d07-a60c-0f592b430c49";
	const registration = join(
		root,
		"machine-workspaces",
		machineAttemptWorkspace(attemptId),
		"attempt.json",
	);
	const checkoutOpen = () =>
		existsSync(registration) &&
		JSON.parse(readFileSync(registration, "utf8")).expiresAt > Date.now();
	let runId = "";
	const event = (kind: string | undefined) => {
		const found = cloud.read(kind, checkoutOpen());
		return {
			events: found
				? [{ kind, runId, conversationId: "cto:thread-1", ...found }]
				: [],
		};
	};
	const tools = {
		discover: {
			search: async ({ query }: { query: string }) => ({
				results: [
					{
						callable:
							query === "list_tedis"
								? "tedis.list_tedis"
								: "cognitive.list_cognitive_runtime_events",
						authorized: true,
					},
				],
			}),
		},
		tedis: {
			list_tedis: async () => ({ data: [{ id: "tedi-id", slug: "cto" }] }),
		},
		cognitive: {
			list_cognitive_runtime_events: async ({ kind }: { kind?: string }) =>
				event(kind),
		},
		cto: {
			read_messages: async () => ({ __tedix_truncated: true, preview: "" }),
			run_tedi_turn: async (input: { client_request_id: string }) => {
				runId = `tedi-id:mcp:${input.client_request_id}`;
				return { run_id: runId, ...cloud.send() };
			},
		},
	};
	const gateway = Bun.serve({
		port: 0,
		async fetch(request) {
			const { id, method, params } = (await request.json()) as {
				id: string;
				method: string;
				params: { arguments: { code: string } };
			};
			if (method === "server/discover")
				return Response.json({
					jsonrpc: "2.0",
					id,
					result: { supportedVersions: ["2026-07-28"], capabilities: {} },
				});
			const program = new Function(
				...Object.keys(tools),
				`return (${params.arguments.code})()`,
			);
			const result = await program(...Object.values(tools)).then(
				(value: unknown) => ({
					structuredContent: { executionId: "execution", result: value },
				}),
				(error: Error) => ({
					isError: true,
					content: [
						{ type: "text", text: `Execution error: ${error.message}` },
					],
				}),
			);
			return Response.json({
				jsonrpc: "2.0",
				id,
				result: { resultType: "complete", content: [], ...result },
			});
		},
	});
	const url = `http://127.0.0.1:${gateway.port}/mcp`;
	try {
		writeWorkspaceCredentials(
			"acme",
			{
				loginId: "login",
				mcpUrl: url,
				org: "org_acme",
				oauthTokens: { access_token: "token", token_type: "Bearer" },
			},
			{ configDir: root },
		);
		writeFileSync(
			join(root, RUNNERS_FILE),
			JSON.stringify({
				version: 1,
				runners: [
					{
						workspace: "acme",
						organization: "org_acme",
						executor: "tedi",
						tedi: "cto",
						repo,
						machineWriteMode: "allow",
					},
				],
			}),
		);
		mkdirSync(join(root, "machine-tools"));
		writeFileSync(
			machineServingPath(env),
			JSON.stringify({
				identity: JSON.stringify(machineToolsIdentity(env)),
				pid: process.pid,
				at: Date.now(),
				writePolicy: "allow",
			}),
		);
		let output = "";
		let errors = "";
		const exit = await runSessionTurn(brief, {
			receipt: { attemptId, itemId: "work-1", session: "tedi:thread-1" },
			item: { id: "work-1", projectId: "project-1" },
			selection: { executor: "tedi" },
			thread: {
				thread: { id: "thread-1" },
				model: "cto",
				modelProvider: "tedix",
			},
			scope: ["--workspace", "acme", "--organization", "org_acme"],
			repo,
			machineName: "Studio",
			run: { followUpTurns: 0 },
			ownerEnv: env,
			stopping: () => false,
			save: () => {},
			leaseExpiry: () => Date.now() + 60_000,
			launch: async (args: string[]) => {
				const child = Bun.spawn(
					[
						process.execPath,
						join(import.meta.dir, "index.ts"),
						...args.slice(args.lastIndexOf("--") + 1).slice(2),
					],
					{ env, stdin: Bun.file(brief), stdout: "pipe", stderr: "pipe" },
				);
				[output, errors] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				return child.exited;
			},
			tediStatus: () => ({ available: true }),
			log: () => {},
		} as unknown as Parameters<typeof runSessionTurn>[1]);
		return { exit, output, errors, openAfter: checkoutOpen() };
	} finally {
		await gateway.stop(true);
		rmSync(root, { recursive: true, force: true });
	}
}

test("a turn resumed after a restart is followed to its end through unusable replies", async () => {
	const open: boolean[] = [];
	let reads = 0;
	const turn = await resumeTurn({
		// The restarted process sends the same request again and loses the reply.
		send: () => {
			throw new Error("Service unavailable");
		},
		read: (kind, checkoutOpen) => {
			open.push(checkoutOpen);
			if (reads++ < 2) throw new Error("Tedi messages unavailable");
			if (kind === "message.completed")
				return { payload: { role: "assistant", content: "Committed" } };
			return kind === "run.completed" || kind === undefined ? {} : null;
		},
	});
	expect(turn).toMatchObject({ exit: 0, output: "Committed" });
	expect(open).not.toContain(false);
	expect(turn.openAfter).toBe(false);
}, 60_000);

test("a refused resume ends at once as an interruption", async () => {
	const turn = await resumeTurn({
		send: () => ({ accepted: true }),
		read: () => {
			throw new Error("FORBIDDEN: Missing scope mcp:memory.read");
		},
	});
	expect(turn).toMatchObject({ exit: CONTACT_LOST_EXIT, openAfter: false });
	expect(turn.errors).toContain("FORBIDDEN");
}, 60_000);
