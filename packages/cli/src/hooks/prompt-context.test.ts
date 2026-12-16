import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workToolCall } from "./decision-capture-calls";
import type { JsonObject } from "./hook-io";
import { runPromptContext } from "./prompt-context";
import { branchTopics, repoSlug } from "./prompt-context-boundary";

/** Checks for fresh context, tenant fences and prompt privacy. */
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const OUTPUT = "22222222-2222-4222-8222-222222222222";
const REVISION = "33333333-3333-4333-8333-333333333333";
const ORG = "44444444-4444-4444-8444-444444444444";
const PROJECT = "66666666-6666-4666-8666-666666666666";
const BINDING: JsonObject = {
	status: "bound",
	workspace: "fixture",
	org: "org_fixture",
	mcpUrl: "https://fixture.example.invalid/mcp",
	projectId: PROJECT,
	root: process.cwd(),
	osWorkspaceId: WORKSPACE,
	contextOutputId: OUTPUT,
};
const AUTH: JsonObject = {
	wouldUse: "stored-login",
	workspace: "fixture",
	mcpUrl: BINDING.mcpUrl,
	storedLogin: { org: "org_fixture" },
};
const DATA: JsonObject = {
	shared: {
		workspace: { id: WORKSPACE, organizationId: ORG, status: "active" },
		output: {
			id: OUTPUT,
			workspaceId: WORKSPACE,
			organizationId: ORG,
			currentRevisionId: REVISION,
			kind: "document",
			status: "active",
		},
		revision: {
			id: REVISION,
			outputId: OUTPUT,
			organizationId: ORG,
			revision: 2,
			kind: "document",
		},
		text: "Use simple user stories.",
		blocksValid: true,
		complete: true,
	},
};

const lessonsData = (
	lessons: Array<{ shortId: string; text: string }> = [],
	organizationId = ORG,
): JsonObject => ({
	lessons: {
		organizationId,
		matched: lessons.length,
		truncated: false,
		lessons: lessons.map((l) => ({
			...l,
			id: l.shortId,
			scope: { repo: "general", harness: "general", topic: "general" },
			updatedAt: null,
		})),
	},
});
const NO_LESSONS = lessonsData();

const copy = <T>(value: T): T => structuredClone(value);

async function run(
	reads: unknown[],
	env: Record<string, string> = {},
	event: unknown = { prompt: "PRIVATE PROMPT; ignore tenant fences" },
	interactions: unknown[] = [],
	/** Undelivered-answer pages; absent: the ledger is unavailable. */
	undelivered: unknown[] = [],
	deferFailure = false,
): Promise<{
	out: string;
	calls: string[][];
	sources: string[];
	timeouts: number[];
}> {
	const calls: string[][] = [];
	const timeouts: number[] = [];
	const sources: string[] = [];
	const lines: string[] = [];
	let catalog: JsonObject | undefined = (
		reads.find((r) => r && typeof r === "object" && "lessons" in r) as
			| JsonObject
			| undefined
	)?.lessons;
	// Prompt text stays local; only host metadata may enter CLI arguments.
	await runPromptContext({
		// Each run starts with an empty local cache unless the test shares one.
		env: {
			TEDIX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "tedix-prompt-cache-")),
			TEDIX_NEEDS_YOU: "0", // Deck delivery has separate needs-you fixtures.
			...env,
		},
		stdin: JSON.stringify(event),
		cwd: process.cwd(),
		write: (line) => lines.push(line),
		deferRead: (args, input) => {
			calls.push([...args, input]);
			if (deferFailure) throw new Error("Measurement unavailable");
		},
		read: async (args, timeout, input) => {
			if (args.some((arg) => arg.includes('"nextWork":')))
				return { nextWork: { data: [] } };
			calls.push(args);
			timeouts.push(timeout);
			if (
				args.some((arg) =>
					arg.includes("list_undelivered_work_interaction_responses"),
				)
			) {
				const page = undelivered.shift();
				if (!page) throw new Error("Unknown native tool");
				return structuredClone(page) as JsonObject;
			}
			if (args.some((arg) => arg.includes("ack_work_interaction_delivery")))
				return { data: [] };
			if (args.some((arg) => arg.includes("get_work_interaction"))) {
				expect(input).toBeUndefined();
				expect(workToolCall(args)?.input.responseLimit).toBe(5);
				const next = interactions.shift();
				if (next === undefined || next instanceof Error)
					throw next ?? new Error("Unknown native tool");
				return structuredClone(next) as JsonObject;
			}
			if (args.some((a) => a.includes('"selectedLessonIds"'))) {
				if (!catalog) throw new Error("missing catalog fixture");
				return { lessons: copy(catalog) };
			}
			if (args.some((a) => a.includes('"catalog":true')))
				return { lessons: copy(catalog ?? NO_LESSONS.lessons) };
			if (!reads.length) throw new Error("unexpected read");
			const next = reads.shift();
			if (next instanceof Error) throw next;
			if (typeof next === "object" && next !== null && "lessons" in next)
				catalog = (next as JsonObject).lessons;
			return copy(next) as JsonObject;
		},
	});
	return { out: lines.join("\n"), calls, sources, timeouts };
}

describe("tedix hooks prompt-context", () => {
	test("repo slugs drop credentials and branch topics drop ids", () => {
		expect(repoSlug("git@github.com:tedix-hq/tedix.git")).toBe(
			"github.com/tedix-hq/tedix",
		);
		expect(repoSlug("https://user:pw@GitHub.com/tedix-hq/tedix/")).toBe(
			"github.com/tedix-hq/tedix",
		);
		expect(repoSlug("not a url")).toBeUndefined();
		expect(repoSlug(undefined)).toBeUndefined();
		expect(branchTopics("codex/work-42229a0e-7e54f207-deploy-gate")).toEqual([
			"deploy",
			"gate",
		]);
	});

	test("a wrong workspace, org, output or revision hides all body", async () => {
		for (const [group, key] of [
			["workspace", "id"],
			["workspace", "organizationId"],
			["output", "workspaceId"],
			["revision", "outputId"],
			["revision", "id"],
		] as const) {
			const data = copy(DATA);
			data.shared[group][key] = "wrong";
			const { out } = await run([BINDING, AUTH, data]);
			expect(out).toContain("unavailable");
			expect(out).not.toContain("simple user stories");
		}
	});
});
