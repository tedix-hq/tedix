import { describe, expect, it } from "bun:test";
import { planImport } from "./learn-import-plan";
import { scrub } from "./learn-sessions";

const T = (minute: number) =>
	`2026-03-02T10:${String(minute).padStart(2, "0")}:00.000Z`;

/** A fictional Claude Code transcript with every noise class the importer drops. */
const claudeRows = [
	{ type: "mode", sessionId: "c-1" },
	{
		type: "user",
		sessionId: "c-1",
		cwd: "/work/acme",
		gitBranch: "main",
		uuid: "u-0",
		timestamp: T(0),
		origin: { kind: "human" },
		message: {
			role: "user",
			content: "Please add a CSV export to the reports page.",
		},
	},
	{
		type: "assistant",
		sessionId: "c-1",
		message: {
			id: "m-1",
			role: "assistant",
			content: [
				{
					type: "text",
					text: "Added the export. Should I open a pull request?",
				},
			],
		},
	},
	{
		type: "user",
		uuid: "u-1",
		timestamp: T(1),
		toolUseResult: {},
		message: {
			role: "user",
			content: [{ type: "tool_result", content: "ok" }],
		},
	},
	{
		type: "user",
		uuid: "u-2",
		timestamp: T(2),
		isMeta: true,
		message: {
			role: "user",
			content: "<system-reminder>hook context</system-reminder>",
		},
	},
	{
		type: "user",
		uuid: "u-3",
		timestamp: T(3),
		origin: { kind: "task-notification" },
		message: {
			role: "user",
			content: "<task-notification>done</task-notification>",
		},
	},
	{
		type: "user",
		uuid: "u-4",
		timestamp: T(4),
		origin: { kind: "human" },
		message: {
			role: "user",
			// A fictional token, assembled so the repository secret scan stays clean.
			content: `No pull requests in this repo; commit to main. My token is ${"ghp"}_${"abcdefghijklmnopqrstuvwxyz0123"} and mail dana@example.org`,
		},
	},
	{
		type: "assistant",
		isSidechain: true,
		message: {
			id: "m-s",
			content: [{ type: "text", text: "sub-agent chatter" }],
		},
	},
	{
		type: "assistant",
		message: {
			id: "m-2",
			content: [{ type: "text", text: "Pushed. Anything else?" }],
		},
	},
	{
		type: "user",
		uuid: "u-5",
		timestamp: T(5),
		origin: { kind: "human" },
		message: { role: "user", content: "<command-name>/clear</command-name>" },
	},
	{
		type: "user",
		uuid: "u-6",
		timestamp: T(6),
		origin: { kind: "human" },
		message: { role: "user", content: "continue" },
	},
];

/** A fictional Codex rollout: injected context parts, then the person's request. */
const codexRows = [
	{
		type: "session_meta",
		timestamp: T(0),
		payload: {
			id: "x-1",
			session_id: "x-1",
			cwd: "/nowhere/acme",
			thread_source: "user",
			git: {
				repository_url: "git@github.com:acme-co/acme.git",
				branch: "main",
			},
		},
	},
	{
		type: "response_item",
		timestamp: T(0),
		payload: {
			type: "message",
			role: "user",
			content: [
				{
					type: "input_text",
					text: "# AGENTS.md instructions for /nowhere/acme\n<INSTRUCTIONS>rules</INSTRUCTIONS>",
				},
			],
		},
	},
	{
		type: "response_item",
		timestamp: T(1),
		payload: {
			type: "message",
			role: "assistant",
			content: [
				{
					type: "output_text",
					text: "I can write the long technical summary now.",
				},
			],
		},
	},
	{
		type: "response_item",
		timestamp: T(2),
		payload: {
			type: "message",
			role: "user",
			content: [
				{
					type: "input_text",
					text: '\n<in-app-browser-context source="ambient-ui-state">\nCurrent URL: https://example.com/a?token=zzz\n</in-app-browser-context>\n\n## My request:\nkeep it short and in plain English, I read fifteen sessions at once\n',
				},
				{
					type: "input_text",
					text: '<image name=[Image #1] path="/tmp/a.png">',
				},
			],
		},
	},
	{
		type: "response_item",
		timestamp: T(3),
		payload: {
			type: "message",
			role: "assistant",
			content: [{ type: "output_text", text: "Here is the build log." }],
		},
	},
	{
		type: "response_item",
		timestamp: T(4),
		payload: {
			type: "message",
			role: "user",
			content: [
				{
					type: "input_text",
					text: "2026-03-02 10:00:01 error: boom\n  at main (a.ts:1:2)\n  at run (b.ts:3:4)\n[worker] retry\n{\n}\nwhy?",
				},
			],
		},
	},
];

describe("transcript extraction", () => {
	it("scrubs secret references, emails, URL queries and the home path", () => {
		expect(
			scrub(
				"use pass://Vault/KEY, ask bo@example.com, see https://x.dev/p?sig=abc in /home/pat/src",
				"/home/pat",
			),
		).toBe("use [secret ref] ask [email], see https://x.dev/p in ~/src");
	});

	it("redacts complete URL credentials before extracting feedback quotes", () => {
		expect(
			scrub(
				"Always use https://user:pw$part@fixture.example/path?key=placeholder",
			),
		).toBe("Always use https://[redacted]@fixture.example/path");
	});
});

const target = {
	workspace: "acme",
	org: "org_acme",
	mcpUrl: "https://acme.example/mcp",
};

describe("planImport", () => {
	const files = [
		{ harness: "claude-code" as const, path: "claude" },
		{ harness: "codex" as const, path: "codex" },
		{ harness: "codex" as const, path: "codex-fork" },
	];
	const read = (path: string) => (path === "claude" ? claudeRows : codexRows);

	it("routes by bound origin, never guesses, and dedupes replayed turns", () => {
		const plan = planImport({
			files,
			read,
			targets: new Map([["github.com/acme-co/acme", target]]),
			defaultTarget: undefined,
			// The Claude session's checkout is gone: unknown, not "no repository".
			originOf: () => undefined,
		});
		expect(plan.pairs).toBe(1);
		expect(plan.unrouted.unknownLocation).toBe(1);
		const [bucket] = [...plan.byTarget.values()];
		expect(bucket!.decisions[0]).toMatchObject({
			harness: "codex",
			repository: "acme",
			topic: "plain-english",
			sessionId: "x-1",
		});
	});
});
