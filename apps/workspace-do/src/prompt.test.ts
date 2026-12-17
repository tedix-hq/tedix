import { describe, expect, test } from "bun:test";
import type {
	MemoryEntry,
	MemoryRevision,
} from "@tedix/agent-governance/types";
import {
	buildSystemPrompt,
	dynamicPromptSuffix,
	markOtherReplies,
	staticPromptPrefix,
} from "./prompt";
import { workspaceTedi } from "./tedi";

describe("prompt", () => {
	test("dynamic suffix comes after the prefix", () => {
		const prompt = buildSystemPrompt({
			workspaceName: "Programme workspace",
			nowIso: "2026-11-07T17:00:00.000Z",
		});
		expect(prompt.startsWith(staticPromptPrefix())).toBe(true);
		expect(prompt.indexOf("Workspace: Programme workspace")).toBeGreaterThan(
			prompt.indexOf("interface Env"),
		);
		expect(
			dynamicPromptSuffix({ workspaceName: "x", nowIso: "t" }),
		).not.toContain("tedi");
	});

	test("a guest tedi's own prompt leads and the workspace rules follow", () => {
		const prompt = buildSystemPrompt({
			workspaceName: "Programme workspace",
			nowIso: "2026-11-07T17:00:00.000Z",
			tediPrompt: "You are Pat Example, a tedi.",
		});
		expect(prompt.startsWith("You are Pat Example, a tedi.\n\n")).toBe(true);
		expect(prompt).not.toContain("You are the agent of one Tedix workspace");
		expect(prompt.indexOf("How to act:")).toBeGreaterThan(0);
		expect(prompt).toContain("interface Env");
		const gmailSearch = 'env.tedi.list({ query: "search_threads" })';
		expect(prompt.indexOf(gmailSearch)).toBeGreaterThan(0);
		expect(prompt.indexOf(gmailSearch)).toBeLessThan(
			prompt.indexOf("env.accounts.describe(resourceId)"),
		);
		expect(staticPromptPrefix()).not.toContain(gmailSearch);
	});

	test("the cost review's parse step reads a full 7-day result from env.tedi.call", async () => {
		const parse = staticPromptPrefix(true).match(
			/parse it with (JSON\.parse\(.+?\)\))\./,
		)?.[1];
		expect(parse).toBeDefined();
		// Production returned about 15,000 characters across 113 groups.
		const usage = {
			groups: Array.from({ length: 113 }, (_, i) => ({
				bucket: `2026-12-0${i % 7}T00:00:00.000Z`,
				harness: "codex",
				model: `model-${i}`,
				costUsd: i + 0.01,
				runs: 1,
				input: 1_000_000,
				output: 20_000,
			})),
			credits: [{ bucket: "2026-12-01", credits: 210_560 }],
		};
		const tedi = workspaceTedi({
			guest: async () => ({
				scope: {} as never,
				service: {
					guestToolRun: async () => ({ status: "ok", result: usage }),
				} as never,
			}),
			requestApproval: () => {},
		});
		const reply = await tedi.call({ tool: "tedix.get_agent_usage" });
		if (reply.status !== "ok") throw new Error(reply.status);
		expect(reply.truncated).toBeUndefined();
		expect(new Function("result", `return ${parse}`)(reply.result)).toEqual(
			usage,
		);
	});

	test("a reply someone else wrote is marked with its author; the rest is untouched", () => {
		const person = { role: "user", content: "Hello", timestamp: 1 } as const;
		const reply = (text: string) =>
			({ role: "assistant", content: [{ type: "text", text }] }) as never;
		const history = markOtherReplies(
			[
				{ turnId: "t1", message: person },
				{ turnId: "t1", message: reply("From the agent") },
				{ turnId: "t2", message: person },
				{ turnId: "t2", message: reply("My own") },
			],
			(turnId) => (turnId === "t1" ? "the workspace agent" : null),
		);
		expect(history[0]).toBe(person);
		expect(history[1]).toMatchObject({
			content: [{ text: "[Reply from the workspace agent]\nFrom the agent" }],
		});
		expect(history[3]).toMatchObject({ content: [{ text: "My own" }] });
	});

	test("a referenced skill body is part of the dynamic suffix, not the static prefix", () => {
		const input = {
			workspaceName: "Programme workspace",
			nowIso: "2026-11-07T17:00:00.000Z",
			referencedSkills: [
				{
					slug: "weekly-report",
					title: "Weekly report",
					content: "Step 1: do it",
				},
			],
		};
		expect(dynamicPromptSuffix(input)).toContain('slug="weekly-report"');
		expect(dynamicPromptSuffix(input)).toContain("Step 1: do it");
		expect(staticPromptPrefix()).not.toContain("Step 1: do it");
	});

	test("changes still waiting for a decision are in the turn's context", () => {
		const suffix = dynamicPromptSuffix({
			workspaceName: "Programme workspace",
			nowIso: "2026-11-07T17:00:00.000Z",
			pendingApprovals: [
				{ action: "Creating a new output", target: "Budget" },
				{ action: "Filing a Work Item", target: null },
				{ action: "Edit document “Plan”", staged: true },
			],
		});
		expect(suffix).toContain(
			'<staged_changes note="Changes you staged earlier in this conversation.',
		);
		expect(suffix).toContain("- Edit document “Plan”\n</staged_changes>");
		expect(suffix.slice(suffix.indexOf("<waiting_for_approval"))).not.toContain(
			"Plan",
		);
		expect(suffix).toContain("<waiting_for_approval");
		expect(suffix).toContain("- Creating a new output: Budget");
		expect(suffix).toContain("- Filing a Work Item\n");
		expect(staticPromptPrefix()).not.toContain("Budget");
		expect(
			dynamicPromptSuffix({
				workspaceName: "Programme workspace",
				nowIso: "2026-11-07T17:00:00.000Z",
			}),
		).not.toContain("waiting_for_approval");
	});

	test("approved workspace memory is recalled as durable memory, not chat history", () => {
		const revision = (
			key: string,
			number: number,
			value: unknown,
			review: MemoryRevision["review"],
			extra: Partial<MemoryRevision> = {},
		): MemoryRevision => ({
			revisionId: `${key}-${number}`,
			key,
			revision: number,
			value,
			hash: `hash-${key}-${number}`,
			writtenAt: `2026-11-26T10:00:0${number}.000Z`,
			provenance: {
				actor: { id: "u1", kind: "user", organizationId: "org_test" },
				source: { surface: "workspace_object", traceId: `turn-${number}` },
			},
			review,
			...extra,
		});
		const approved = revision("language", 1, "German", "approved", {
			reviewedBy: "reviewer",
			reviewedAt: "2026-11-26T10:01:00.000Z",
		});
		const pending = revision("language", 2, "French", "pending");
		const pendingOnly = revision("pending-only", 1, "not durable", "pending");
		const entries: MemoryEntry[] = [
			{ key: "language", current: pending, approved },
			{ key: "pending-only", current: pendingOnly },
			{
				key: "rejected",
				current: revision("rejected", 1, "rejected value", "rejected"),
			},
		];
		const suffix = dynamicPromptSuffix({
			workspaceName: "Programme workspace",
			nowIso: "2026-11-26T10:02:00.000Z",
			workspaceMemory: entries,
			workspaceMemoryQuery: "What language should I use?",
		});
		expect(suffix).toContain("<durable_workspace_memory");
		expect(suffix).toContain('"language": "German"');
		expect(suffix).toContain("approved by");
		expect(suffix).toContain("not this conversation's history");
		expect(suffix).not.toContain("French");
		expect(suffix).not.toContain("pending-only");
		expect(suffix).not.toContain("rejected value");
		expect(staticPromptPrefix()).toContain("earlier chat messages are not");

		const brief = revision(
			"area.brief",
			1,
			"Keep the Mac usable offline",
			"approved",
		);
		const crowded = dynamicPromptSuffix({
			workspaceName: "Desktop",
			nowIso: "2026-11-26T10:02:00.000Z",
			workspaceMemoryQuery: "release",
			workspaceMemory: [
				...Array.from({ length: 25 }, (_, i) => {
					const item = revision(`release-${i}`, 1, "release", "approved");
					return { key: item.key, current: item, approved: item };
				}),
				{
					key: brief.key,
					approved: brief,
					current: revision(brief.key, 2, "unreviewed change", "pending"),
				},
			],
		});
		expect(crowded).toContain("Keep the Mac usable offline");
		expect(crowded).not.toContain("unreviewed change");
		expect(crowded.match(/"release-\d+":/g)).toHaveLength(19);
	});
});
