import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldSubagents } from "./learn-facts";
import { claudeFacts } from "./learn-transcript-facts";
import { runProfile } from "./learn-profile";
import { publicText, type SessionSummary } from "./learn-profile-digest";
import { publishDocSource } from "./learn-profile-document";
import { readProfileState } from "./learn-profile-state";
import { describeWorkstreams } from "./learn-profile-workstream-description";
import type { Workstream } from "./learn-profile-workstream-types";

function transcript(path: string, bytes = 0, subagent = false) {
	return { harness: "claude-code" as const, path, bytes, mtimeMs: 0, subagent };
}

function ask(sessionId: string, content: string, timestamp: string) {
	return { type: "user", sessionId, timestamp, message: { content } };
}

async function withProfileHome(run: (home: string) => void | Promise<void>) {
	const home = mkdtempSync(join(tmpdir(), "tedix-learn-profile-"));
	try {
		await run(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

it("samples a session from each day before repeating a day across threads", async () => {
	const days = Array.from(
		{ length: 18 },
		(_, i) => `2026-03-${String(18 - i).padStart(2, "0")}`,
	);
	const dates = [
		`${days[0]}T12:00:00Z`,
		...days.map((day) => `${day}T10:00:00Z`),
	];
	const sessions = await Promise.all(
		dates.map(async (timestamp, i) => {
			const sessionId = `session-${i}`;
			const facts = await claudeFacts(transcript(`${sessionId}.jsonl`), [
				ask(sessionId, sessionId, timestamp),
			]);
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
				sessions: [sessions[0]!, ...sessions.slice(2)],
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
	expect(sampledDays).toEqual(days);
});

it("folds distinct subject-only commits into the parent without duplicates", async () => {
	const facts = (path: string, subagent: boolean, subjects: string[]) =>
		claudeFacts(transcript(path, 0, subagent), [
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
		]);
	const parent = await facts("/transcripts/parent.jsonl", false, [
		"Parent fix",
	]);
	const child = await facts(
		"/transcripts/parent/subagents/agent-child.jsonl",
		true,
		["Parent fix", "Child fix"],
	);
	const [folded] = foldSubagents([parent!, child!]);
	expect(folded?.commits.map(({ subject }) => subject)).toEqual([
		"Parent fix",
		"Child fix",
	]);
});

it("counts an ask with an unreadable timestamp without recording its hour", async () => {
	const facts = await claudeFacts(transcript("session.jsonl"), [
		ask("profile-timestamp-test", "hello", "not-a-date"),
	]);
	expect(facts).toMatchObject({ askCount: 1, hours: [] });
});

it("finishes the profile when reading the inbox rejects with a string", async () => {
	await withProfileHome(async (home) => {
		const path = join(home, "session.jsonl");
		const contents = ["Review the pricing FAQ", "Update the billing example"]
			.map((content) =>
				JSON.stringify(
					ask("profile-inbox-test", content, "2026-03-01T10:00:00Z"),
				),
			)
			.join("\n");
		writeFileSync(path, contents);
		const output: string[] = [];
		const exitCode = await runProfile([], {
			home,
			stateDir: home,
			transcripts: [transcript(path, contents.length)],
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
	});
});

it("discards a version 1 cache with invalid facts or summaries", async () => {
	await withProfileHome((home) => {
		const path = join(home, "state.json");
		for (const fields of [
			{ facts: null, summaries: {} },
			{ facts: {}, summaries: [] },
		]) {
			writeFileSync(path, JSON.stringify({ version: 1, ...fields }));
			expect(readProfileState(path)).toEqual({
				version: 1,
				facts: {},
				summaries: {},
			});
		}
	});
});

describe("profile summaries", () => {
	it("fits whole restored links within the public text limit", () => {
		const links = Array.from(
			{ length: 3 },
			(_, i) =>
				`https://os.tedix.dev/work/items/00000000-0000-4000-8000-00000000000${i}`,
		);
		const fitting = links.slice(0, 2).join(" ");
		expect(publicText(links.join(" "), fitting.length + 10)).toBe(
			`${fitting}…`,
		);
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
	type Workspace = {
		id: string;
		name: string;
		visibility: string;
		description: string;
	};
	type WorkspaceQuery = { search: string; offset: number };
	const marker = "tedix learn personal space for member-robin";

	function run(list: (query: WorkspaceQuery) => unknown, existing?: Workspace) {
		let workspace = existing;
		const os = {
			get_os_workspace: async () => ({ ok: false }),
			list_os_workspaces: async (query: WorkspaceQuery) => list(query),
			create_os_workspace: async (input: Omit<Workspace, "id">) => {
				if (workspace) throw new Error("Created a duplicate workspace");
				workspace = { id: "ws-new", ...input };
				return { workspace };
			},
			update_os_workspace: async ({
				workspaceId,
				...fields
			}: Partial<Workspace> & { workspaceId: string }) => {
				if (!workspace || workspace.id !== workspaceId)
					throw new Error("Unknown workspace");
				return { workspace: Object.assign(workspace, fields) };
			},
			create_os_output: async ({ workspaceId }: { workspaceId: string }) => {
				if (workspace?.id !== workspaceId || workspace.visibility !== "private")
					throw new Error("Cannot publish outside the private workspace");
				return { output: { id: "out-1" } };
			},
		};
		const source = publishDocSource({
			workspaceId: existing ? "ws-stale" : undefined,
			spaceName: "Robin",
			blocks: [],
		});
		const program = new Function(
			"os",
			"organizations",
			`return (${source})();`,
		);
		return program(os, {
			get_mine: async () => ({ id: "member-robin" }),
		}) as Promise<unknown>;
	}

	it("finds a legacy workspace on a later page and makes it private before publishing", async () => {
		const existing = {
			id: "ws-old",
			name: "Robin (personal)",
			visibility: "org",
			description: `(${marker})`,
		};
		await expect(
			run(({ search, offset }) => {
				if (search !== marker) return { items: [] };
				return offset === 0
					? { items: [{ id: "ws-other" }], truncated: true }
					: { items: [existing] };
			}, existing),
		).resolves.toMatchObject({ workspaceId: existing.id, outputId: "out-1" });
		expect(existing.name).toBe("Robin");
	});

	it("falls back to a private workspace when the list never finishes", async () => {
		let pages = 0;
		await expect(
			run(() => {
				if (++pages > 10)
					throw new Error("Workspace search exceeded its request budget");
				return { items: [{ id: "ws-other" }], truncated: true };
			}),
		).resolves.toMatchObject({ workspaceId: "ws-new", outputId: "out-1" });
	});

	it("falls back to a private workspace when listing fails", async () => {
		await expect(
			run(() => ({
				ok: false,
				items: [{ id: "ws-untrusted", description: marker }],
			})),
		).resolves.toMatchObject({ workspaceId: "ws-new", outputId: "out-1" });
	});
});
