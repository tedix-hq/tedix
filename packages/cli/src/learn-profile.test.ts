import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldSubagents } from "./learn-facts";
import { claudeFacts } from "./learn-transcript-facts";
import { runProfile } from "./learn-profile";
import { publicText, type SessionSummary } from "./learn-profile-digest";
import { publishDocSource } from "./learn-profile-document";
import { readAllFacts, readProfileState } from "./learn-profile-state";
import { describeWorkstreams } from "./learn-profile-workstream-description";
import type { Workstream } from "./learn-profile-workstream-types";

it("samples a session from each day before repeating a day across threads", async () => {
	const dates = [
		"2026-03-18T12:00:00.000Z",
		"2026-03-18T11:00:00.000Z",
		"2026-03-18T10:00:00.000Z",
		...Array.from(
			{ length: 17 },
			(_, i) => `2026-03-${String(17 - i).padStart(2, "0")}T10:00:00.000Z`,
		),
	];
	const sessions = await Promise.all(
		dates.map(async (timestamp, i) => {
			const sessionId = `session-${i}`;
			const facts = await claudeFacts(
				{
					harness: "claude-code",
					path: `${sessionId}.jsonl`,
					subagent: false,
					bytes: 0,
					mtimeMs: 0,
				},
				[
					{
						type: "user",
						sessionId,
						timestamp,
						message: { content: sessionId },
					},
				],
			);
			if (!facts) throw new Error(`Missing facts for ${sessionId}`);
			return facts;
		}),
	);
	const summaries = new Map(
		sessions.map((f) => [
			f.key,
			{
				goal: f.sessionId,
				outcome: "reviewed",
				status: "done",
				artifacts: [],
				openLoops: [],
				workstream: "",
				people: [],
				orgs: [],
				preferences: [],
			} satisfies SessionSummary,
		]),
	);
	const workstream: Workstream = {
		key: "sample",
		name: "Sample",
		description: "",
		sessions,
		parts: [
			{
				name: "First",
				sessions: [sessions[0]!, sessions[2]!, ...sessions.slice(3)],
				line: "",
			},
			{ name: "Second", sessions: [sessions[1]!], line: "" },
		],
		from: dates.at(-1)!,
		to: dates[0]!,
		days: 18,
		shipped: 0,
		weight: 18,
		status: "active",
		state: "",
		next: "",
		openLoops: [],
		items: [],
	};
	let prompt = "";
	await describeWorkstreams(
		[workstream],
		summaries,
		async (input) => {
			prompt = input;
			return "[]";
		},
		"2026-03-19",
	);
	const sampledDays = Array.from(
		prompt.matchAll(/^- (\d{4}-\d{2}-\d{2}) /gm),
		([, day]) => day,
	);
	expect(sampledDays).toEqual([
		...new Set(dates.map((date) => date.slice(0, 10))),
	]);
});

it("folds distinct subject-only commits into the parent without duplicates", async () => {
	const facts = (path: string, subagent: boolean, subjects: string[]) =>
		claudeFacts(
			{ harness: "claude-code", path, subagent, bytes: 0, mtimeMs: 0 },
			[
				{
					type: "assistant",
					sessionId: "parent",
					message: {
						content: subjects.map((subject, index) => ({
							type: "tool_use",
							id: `commit-${index}`,
							name: "Bash",
							input: { command: `git commit -m "${subject}"` },
						})),
					},
				},
			],
		);
	const parent = await facts("/transcripts/parent.jsonl", false, [
		"Parent fix",
	]);
	const child = await facts(
		"/transcripts/parent/subagents/agent-child.jsonl",
		true,
		["Parent fix", "Child fix"],
	);
	const [folded] = foldSubagents([parent!, child!]);
	expect(folded?.commits).toEqual([
		{ sha: "", subject: "Parent fix" },
		{ sha: "", subject: "Child fix" },
	]);
});

it("counts an ask with an unreadable timestamp without recording its hour", async () => {
	const facts = await claudeFacts(
		{
			harness: "claude-code",
			path: "session.jsonl",
			subagent: false,
			bytes: 0,
			mtimeMs: 0,
		},
		[
			{
				type: "user",
				sessionId: "profile-timestamp-test",
				timestamp: "not-a-date",
				message: { content: "hello" },
			},
		],
	);
	expect(facts).toMatchObject({ askCount: 1, hours: [] });
});

it("finishes the profile when reading the inbox rejects with a string", async () => {
	const home = mkdtempSync(join(tmpdir(), "tedix-learn-profile-"));
	try {
		const path = join(home, "session.jsonl");
		const transcript = ["Review the pricing FAQ", "Update the billing example"]
			.map((content) =>
				JSON.stringify({
					type: "user",
					sessionId: "profile-inbox-test",
					timestamp: "2026-03-01T10:00:00.000Z",
					message: { content },
				}),
			)
			.join("\n");
		writeFileSync(path, transcript);
		const output: string[] = [];
		const exitCode = await runProfile([], {
			home,
			stateDir: home,
			transcripts: [
				{
					harness: "claude-code",
					path,
					subagent: false,
					bytes: transcript.length,
					mtimeMs: 0,
				},
			],
			notes: [],
			goals: new Map(),
			runModel: async () => "{}",
			defaultTarget: {
				workspace: "test",
				org: "test",
				mcpUrl: "https://example.test/mcp",
			},
			write: (line) => output.push(line),
			read: async (_args, _timeout, source) => {
				if (source?.includes("work.list_work_interactions"))
					return Promise.reject("inbox unavailable");
				if (source?.includes("os.create_os_output"))
					return { workspaceId: "ws-test", outputId: "out-test" };
				return {};
			},
		});
		expect(output).toContain("  reading your inbox failed: inbox unavailable");
		expect(exitCode).toBe(0);
		expect(output.at(-1)).toMatch(
			/^What Tedix knows about you: .*\/outputs\/out-test$/,
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

describe("readProfileState", () => {
	it("resets malformed version 1 caches so facts can be read", async () => {
		const home = mkdtempSync(join(tmpdir(), "tedix-learn-profile-"));
		try {
			const path = join(home, "state.json");
			for (const cached of [
				{ version: 1 },
				{ version: 1, facts: null, summaries: {} },
				{ version: 1, facts: {}, summaries: [] },
			]) {
				writeFileSync(path, JSON.stringify(cached));
				const state = readProfileState(path);
				await expect(readAllFacts([], state, home)).resolves.toEqual([]);
				expect(state).toEqual({ version: 1, facts: {}, summaries: {} });
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("profile summaries", () => {
	it("fits whole restored links within the public text limit", () => {
		const links = Array.from(
			{ length: 10 },
			(_, i) =>
				`https://os.tedix.dev/work/items/00000000-0000-4000-8000-00000000000${i}`,
		);
		const fitting = links.slice(0, 2).join(" ");
		expect(publicText(links.join(" "), 200)).toBe(`${fitting}…`);
		expect(publicText(fitting, fitting.length)).toBe(fitting);
	});

	it("removes contact details and secrets while preserving dates and short numbers", () => {
		const secret = "AcmeFakeToken0123456789".repeat(3);
		const text = publicText(
			`mara@example.test +49 151 2345 6789 ${secret} 2026-03-01 42`,
		);
		for (const privateText of [
			"mara@example.test",
			"+49 151 2345 6789",
			secret,
		])
			expect(text).not.toContain(privateText);
		expect(text).toContain("2026-03-01");
		expect(text).toContain("42");
	});
});

describe("publishDocSource", () => {
	function run(
		existing: Record<string, unknown> | null,
		others: Array<Record<string, unknown>> = [],
		workspaceId?: string,
		listReply?: (input: Record<string, unknown>) => unknown,
	) {
		const calls: Array<[string, Record<string, unknown>]> = [];
		const record =
			(name: string, result: (input: Record<string, unknown>) => unknown) =>
			async (input: Record<string, unknown>) => {
				calls.push([name, input]);
				return result(input);
			};
		const os = {
			get_os_workspace: record("get", () => ({ ok: false })),
			list_os_workspaces: record("list", (input) => {
				if (listReply) return listReply(input);
				const search = typeof input.search === "string" ? input.search : "";
				const limit = Number(input.limit ?? 50);
				const offset = Number(input.offset ?? 0);
				const rows = [...others, ...(existing ? [existing] : [])].filter((w) =>
					`${w.name} ${w.description}`
						.toLowerCase()
						.includes(search.toLowerCase()),
				);
				return {
					items: rows.slice(offset, offset + limit),
					truncated: rows.length > offset + limit,
				};
			}),
			create_os_workspace: record("create", (input) => ({
				workspace: { id: "ws-new", ...input },
			})),
			update_os_workspace: record("update", (input) => ({
				workspace: { ...existing, ...input },
			})),
			create_os_output: record("output", () => ({ output: { id: "out-1" } })),
		};
		const user = { get_mine: async () => ({ id: "member-robin" }) };
		const source = publishDocSource({
			workspaceId,
			spaceName: "Robin",
			blocks: [],
		});
		const program = new Function(
			"os",
			"organizations",
			`return (${source})();`,
		);
		return { calls, result: program(os, user) as Promise<unknown> };
	}

	it("makes an existing org-visible space private and renames it", async () => {
		const { calls, result } = run({
			id: "ws-old",
			name: "Robin (personal)",
			visibility: "org",
			description: "(tedix learn personal space for member-robin)",
		});
		await expect(result).resolves.toMatchObject({ workspaceId: "ws-old" });
		expect(
			calls.filter(([name]) => name === "update").map(([, i]) => i),
		).toEqual([
			{ workspaceId: "ws-old", visibility: "private" },
			{ workspaceId: "ws-old", name: "Robin" },
		]);
	});

	it("reuses its space when more than 200 active workspaces exist", async () => {
		const others = Array.from({ length: 250 }, (_, i) => ({
			id: `ws-${i}`,
			name: `Space ${i}`,
			visibility: "org",
			description: "",
		}));
		const { calls, result } = run(
			{
				id: "ws-old",
				name: "Robin",
				visibility: "private",
				description: "(tedix learn personal space for member-robin)",
			},
			others,
			"ws-stale",
		);
		await expect(result).resolves.toMatchObject({ workspaceId: "ws-old" });
		expect(calls.some(([name]) => name === "create")).toBe(false);
	});

	it("creates a workspace after ten truncated pages without a match", async () => {
		const { calls, result } = run(null, [], undefined, ({ offset }) => {
			// Fail promptly if the generated program would keep paginating.
			expect(Number(offset)).toBeLessThan(2_000);
			return { items: [{ id: "ws-other" }], truncated: true };
		});
		await expect(result).resolves.toEqual({
			workspaceId: "ws-new",
			outputId: "out-1",
			revised: false,
		});
		expect(
			calls
				.filter(([name]) => name === "list")
				.map(([, input]) => input.offset),
		).toEqual(Array.from({ length: 10 }, (_, page) => page * 200));
		expect(calls.find(([name]) => name === "create")?.[1]).toMatchObject({
			visibility: "private",
		});
	});

	it.each([
		{ name: "missing", reply: undefined },
		{
			name: "failed",
			reply: { ok: false, error: "List unavailable", truncated: true },
		},
		{ name: "empty", reply: { items: [], truncated: true } },
	])("creates a workspace when the list reply is $name", async ({ reply }) => {
		const { calls, result } = run(null, [], undefined, ({ offset }) => {
			expect(offset).toBe(0);
			return reply;
		});
		await expect(result).resolves.toMatchObject({ workspaceId: "ws-new" });
		expect(calls.map(([name]) => name)).toEqual(["list", "create", "output"]);
	});
});
