import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileGatewayCooldown } from "../gateway-cooldown";
import type { JsonObject } from "./hook-json";
import { TASK_END, TASK_START } from "../runner-brief";
import { selectPromptLessons } from "./lesson-selection";
import { runPromptContext } from "./prompt-context";
import { repoSlug } from "./prompt-context-boundary";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const OUTPUT = "22222222-2222-4222-8222-222222222222";
const REVISION = "33333333-3333-4333-8333-333333333333";
const ORG = "44444444-4444-4444-8444-444444444444";
const PROJECT = "66666666-6666-4666-8666-666666666666";
const OTHER_PROJECT = "77777777-7777-4777-8777-777777777777";
const WORK = "88888888-8888-4888-8888-888888888888";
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

const LESSON = {
	id: "lesson",
	shortId: "lesson",
	text: "A lesson that needs validation.",
	scope: { repo: "general", harness: "general", topic: "general" },
	updatedAt: null,
};

async function run(
	data: JsonObject,
	onCatalogRead?: (configDir: string) => void,
	binding: JsonObject = BINDING,
) {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-prompt-cache-"));
	const calls: string[][] = [];
	const lines: string[] = [];
	try {
		await runPromptContext({
			env: { TEDIX_CONFIG_DIR: configDir, TEDIX_NEEDS_YOU: "0" },
			stdin: JSON.stringify({ prompt: "Which change needs validation?" }),
			cwd: process.cwd(),
			write: (line) => lines.push(line),
			read: async (args) => {
				calls.push(args);
				if (args.includes("setup")) return structuredClone(binding);
				if (args.includes("auth")) return AUTH;
				if (args.some((arg) => arg.includes('"catalog":true'))) {
					onCatalogRead?.(configDir);
					const lessons = onCatalogRead ? [LESSON] : [];
					return {
						lessons: {
							organizationId: ORG,
							matched: lessons.length,
							truncated: false,
							lessons,
						},
					};
				}
				return structuredClone(data);
			},
		});
		return { out: lines.join("\n"), calls };
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
}

describe("tedix hooks prompt-context", () => {
	test("a turn gets only fitting lessons, once per session", async () => {
		const lesson = (id: string, text: string) => ({
			...LESSON,
			id,
			shortId: id,
			text,
		});
		const lessons = [
			lesson("account", "For login checks use the shared test account."),
			lesson("docs", "Write public docs in plain English."),
			lesson("leftover", "Make sure the login page keeps its session."),
			...["a", "b", "c", "d"].map((id) =>
				lesson(id, `Close the stale review card ${id}.`),
			),
		];
		const pick = async (prompt: string, shownIds: string[] = []) =>
			(await selectPromptLessons(lessons, { prompt, shownIds }))
				.selectedLessonIds;
		const signIn = "Run the login checks with a shared test account";
		expect(await pick(signIn)).toEqual(["account"]);
		expect(await pick(signIn, ["account"])).toEqual([]);
		// One shared phrase, and phrases most lessons hold, are not a fit.
		expect(await pick("Make sure the stale review card is gone")).toEqual([]);
		expect(
			await pick(`<task-notification>${signIn}</task-notification>`),
		).toEqual([]);
		// The rules around a runner's task are not what it is about.
		const brief = (task: string, rules: string) =>
			`Work 1${TASK_START}${task}${TASK_END}${rules}`;
		expect(await pick(brief("Rename a button", signIn))).toEqual([]);
		expect(await pick(brief(signIn, "Rules"))).toEqual(["account"]);
		// A lesson the message already carries is not repeated.
		expect(await pick(`[account] Recalled.\n${signIn}`)).toEqual([]);
		expect(await pick(`${signIn}. ${lessons[0]!.text}`)).toEqual([]);
	});

	test("repo slugs drop credentials and reject invalid origins", () => {
		expect(repoSlug("git@github.com:tedix-hq/tedix.git")).toBe(
			"github.com/tedix-hq/tedix",
		);
		expect(repoSlug("https://user:pw@GitHub.com/tedix-hq/tedix/")).toBe(
			"github.com/tedix-hq/tedix",
		);
		expect(repoSlug("not a url")).toBeUndefined();
	});

	test("a wrong workspace, org, output or revision hides all body", async () => {
		for (const [group, key] of [
			["workspace", "id"],
			["workspace", "organizationId"],
			["output", "workspaceId"],
			["revision", "outputId"],
			["revision", "id"],
		] as const) {
			const data = structuredClone(DATA);
			data.shared[group][key] = "wrong";
			const { out } = await run(data);
			expect(out).toContain("unavailable");
			expect(out).not.toContain(DATA.shared.text);
		}
	});

	test("selected Work may be in another project but not another organization", async () => {
		const work = (organizationId: string) => ({
			...DATA,
			work: {
				item: {
					id: WORK,
					projectId: OTHER_PROJECT,
					organizationId,
					disposition: "accepted",
				},
				comments: [{ id: "c", workItemId: WORK, body: "Latest update." }],
				commentCount: 1,
			},
		});
		const binding = { ...BINDING, workItemId: WORK };
		const same = await run(work(ORG), undefined, binding);
		expect(same.out).toContain("Latest update.");
		expect(same.out).toContain(DATA.shared.text);
		const other = await run(work(WORKSPACE), undefined, binding);
		expect(other.out).toContain("unavailable");
		expect(other.out).not.toContain("Latest update.");
	});

	test.each(["cooldown", "near deadline"] as const)(
		"skips validation when the catalog returns during %s",
		async (condition) => {
			const startedAt = Date.now();
			const clock = spyOn(Date, "now").mockReturnValue(startedAt);
			try {
				const { calls, out } = await run(DATA, (configDir) => {
					if (condition === "cooldown") {
						fileGatewayCooldown({ configDir }).extend(
							BINDING.mcpUrl,
							startedAt + 30_000,
						);
					} else {
						clock.mockReturnValue(startedAt + 13_501);
					}
				});
				expect(calls.flat().some((arg) => arg.includes('"catalog":true'))).toBe(
					true,
				);
				expect(
					calls.flat().some((arg) => arg.includes('"selectedLessonIds"')),
				).toBe(false);
				expect(out).toContain(DATA.shared.text);
				expect(out).not.toContain(LESSON.text);
			} finally {
				clock.mockRestore();
			}
		},
	);
});
