import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { isHoldoutSession } from "@tedix/api-contract/utils/lesson-holdout";
import { createDbClient } from "@tedix/db/client";
import type { ApprovedAgentLessonRow } from "@tedix/db/queries/memory-graph/agent-lesson-statements";
import { learningInteractionEvents } from "@tedix/db/schema/learning-feedback";
import { memoryFacts } from "@tedix/db/schema/memory-facts";
import { readMarks } from "@tedix/db/schema/read-marks";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { selectSessionLessons } from "./agent-session-lesson-selectors";
import { agentTurnTriageContractRouter } from "./agent-turn-triage";

const ORG_1 = "00000000-0000-4000-8000-000000000001";
const ORG_2 = "00000000-0000-4000-8000-000000000002";
const REPLY_AT = "2026-10-01T00:00:00Z";
const REPLY_TEXT = "Keep answers brief.";
const REPLY_EVIDENCE = JSON.stringify({
	version: 1,
	state: "live",
	supportCount: 1,
	sources: [{ kind: "decision", id: "reply-1", quote: REPLY_TEXT }],
});

const row = (
	id: string,
	content: string,
	scope?: Record<string, string>,
	confidence = 0.8,
): ApprovedAgentLessonRow => ({
	id,
	content,
	priority: "active",
	confidence,
	topicKey: null,
	metadata: scope ? { learningFeed: { version: 1, scope } } : null,
	createdAt: null,
	updatedAt: "2026-10-07T00:00:00Z",
});

describe("selectSessionLessons", () => {
	it("keeps general and matching lessons, ranks repo and topic matches first", () => {
		const result = selectSessionLessons(
			[
				row("general-00", "Report the actual cause of a failure."),
				row("deploy-top", "Gate lesson.", { topic: "deploy" }, 0.7),
				row("tedix-repo", "Edit the ops overlay.", { repo: "tedix" }),
				row("other-repo", "Other product only.", { repo: "example-app" }),
				row("codex-only", "Codex sandbox rule.", { harness: "codex" }),
				row("claude-001", "Claude hook rule.", { harness: "claude-code" }),
			],
			{
				harness: "claude-code",
				repo: "git@github.com:Tedix-HQ/tedix.git",
				topics: ["deploy"],
				budgetBytes: 3200,
			},
		);
		expect(result.lessons.map((lesson) => lesson.id)).toEqual([
			"tedix-repo",
			"claude-001",
			"deploy-top",
			"general-00",
		]);
	});

	it("drops repo-scoped lessons when the session has no repo, and trims to budget", () => {
		const text = "é".repeat(150);
		const result = selectSessionLessons(
			[
				row("low", text, undefined, 0.5),
				row("high", text, undefined, 0.9),
				row("middle", text),
				row("repo-only", "Scoped lesson.", { repo: "tedix" }),
			],
			{ harness: "codex", budgetBytes: 650 },
		);
		expect(result.lessons.map((lesson) => lesson.id)).toEqual([
			"high",
			"middle",
		]);
		expect(result).toMatchObject({ matched: 3, truncated: true });
	});

	it("delivers a distilled lesson's rules for the branch's subjects, standing ones whole", () => {
		const mined = (
			id: string,
			title: string,
			rules: { rule: string; subject: string; key: string }[],
			hoisted = false,
		): ApprovedAgentLessonRow => ({
			...row(id, title),
			metadata: { learningFeed: { autoConfirmed: true, hoisted, rules } },
		});
		const rows = [
			mined(
				"standing",
				"How the user works:",
				[
					{
						rule: "Answer short",
						subject: "communication",
						key: "comms.length",
					},
					{ rule: "Push promptly", subject: "git", key: "git.push" },
				],
				true,
			),
			mined("git", "Git and shipping:", [
				{
					rule: "Rebase before pushing",
					subject: "git",
					key: "git.push.rebase",
				},
				{
					rule: "Never open pull requests",
					subject: "git",
					key: "git.pull-requests",
				},
			]),
			mined("tests", "Code and architecture:", [
				{ rule: "Write a test first", subject: "coding", key: "coding.tests" },
			]),
			{ ...row("core", "Call the workers tedis."), priority: "core" as const },
		];
		const branch = selectSessionLessons(rows, {
			harness: "codex",
			topics: ["rebase", "push"],
			budgetBytes: 3200,
		});
		expect(branch.lessons.map((l) => [l.id, l.text])).toEqual([
			[
				"standing",
				"How the user works:\n- Answers: Answer short\n- Git: Push promptly",
			],
			["core", "Call the workers tedis."],
			["git", "Git and shipping:\n- Rebase before pushing"],
		]);
		expect(branch.ruleKeys).toEqual({
			standing: ["comms.length", "git.push"],
			git: ["git.push.rebase"],
		});
		expect(
			selectSessionLessons(rows, {
				harness: "codex",
				budgetBytes: 3200,
			}).lessons.find((lesson) => lesson.id === "git")?.text,
		).toContain("Never open pull requests");
	});
});

function lessonDatabase() {
	const sqlite = new DatabaseSync(":memory:", {
		enableForeignKeyConstraints: false,
	});
	sqlite.exec(schemaDdl(memoryFacts));
	sqlite.exec(schemaDdl(readMarks));
	// The generated DDL omits the database default.
	sqlite.exec(
		schemaDdl(learningInteractionEvents).replace(
			/(created_at\W*\s+text\s+NOT NULL)/i,
			"$1 DEFAULT CURRENT_TIMESTAMP",
		),
	);
	return sqlite;
}

function lessonClient(
	sqlite: DatabaseSync,
	{
		scope = "mcp:messaging.read",
		userId,
		startWorkflow,
	}: {
		scope?: string;
		userId?: string;
		startWorkflow?: () => Promise<{ id: string }>;
	} = {},
) {
	const env = {
		ENVIRONMENT: "test",
		DB: createD1Facade(sqlite),
		MEMORY_REFLECTION_WORKFLOW: { create: startWorkflow },
	} as unknown as CloudflareEnv;
	return createRouterClient(agentTurnTriageContractRouter, {
		context: {
			apiKey: {
				id: "key-1",
				name: "test",
				organizationId: ORG_1,
				scopes: [scope],
			},
			authType: "apikey",
			db: createDbClient(env.DB) as BaseContext["db"],
			env,
			headers: new Headers(),
			organizationId: ORG_1,
			url: new URL("https://api.tedix.test/rpc/agentTurnTriage"),
			...(userId ? { user: { sub: userId } } : {}),
		} as BaseContext,
	});
}

function seedReply(sqlite: DatabaseSync) {
	sqlite.exec(`INSERT INTO learning_interaction_events
		(id, organization_id, actor_type, client_event_id, event_kind, scope_kind, scope_id, surface, occurred_at, metadata)
		VALUES ('reply-1', '${ORG_1}', 'user', 'reply-1', 'answered', 'organization', '${ORG_1}', 'decision_capture', '${REPLY_AT}', '{"answer":"${REPLY_TEXT}"}')`);
}

function seedVisibilityLessons(sqlite: DatabaseSync) {
	seedReply(sqlite);
	sqlite.exec(`INSERT INTO memory_facts
		(id, organization_id, topic_key, content, fact_type, status, review_status, use_policy, visibility, metadata)
		VALUES
		('fact-org-1', '${ORG_1}', 'learning-feed:lesson:general:general:a', 'Org one lesson.', 'preference', 'active', 'confirmed', 'requires_user_confirmation', 'org', NULL),
		('fact-pending', '${ORG_1}', 'learning-feed:decision:general:general:b', 'Unapproved.', 'preference', 'active', 'pending', 'requires_user_confirmation', 'org', NULL),
		('fact-org-2', '${ORG_2}', 'learning-feed:lesson:general:general:a', 'Org two lesson.', 'preference', 'active', 'confirmed', 'requires_user_confirmation', 'org', NULL),
		('fact-mine', '${ORG_1}', 'learning-feed:decision:general:codex:x:user:user-a', 'My lesson.', 'preference', 'active', 'confirmed', 'requires_user_confirmation', 'private',
		 '{"learningFeed":{"ownerUserId":"user-a","evidenceEventIds":["reply-1"],"lastEventAt":"${REPLY_AT}","evidence":${REPLY_EVIDENCE}}}'),
		('fact-theirs', '${ORG_1}', 'learning-feed:decision:general:codex:x:user:user-b', 'Their lesson.', 'preference', 'active', 'confirmed', 'requires_user_confirmation', 'private', '{"learningFeed":{"ownerUserId":"user-b"}}')`);
}

const lessonTexts = (result: { lessons: { text: string }[] }) =>
	result.lessons.map((lesson) => lesson.text).sort();

describe("agent lesson procedures", () => {
	it("returns approved lessons for the caller's tenant and private lessons only for their owner", async () => {
		using sqlite = lessonDatabase();
		seedVisibilityLessons(sqlite);
		const input = { harness: "codex" };
		const org = await lessonClient(sqlite).getSessionLessons(input);
		const owner = await lessonClient(sqlite, {
			userId: "user-a",
		}).getSessionLessons(input);
		expect(lessonTexts(org)).toEqual(["Org one lesson."]);
		expect(lessonTexts(owner)).toEqual(["My lesson.", "Org one lesson."]);
	});

	it("lists visible notebook lessons with their source summaries", async () => {
		using sqlite = lessonDatabase();
		seedVisibilityLessons(sqlite);
		const { lessons } = await lessonClient(sqlite, {
			userId: "user-a",
		}).listLessons({});
		expect(lessons.sort((a, b) => a.id.localeCompare(b.id))).toMatchObject([
			{
				id: "fact-mine",
				learnedFrom: {
					replies: 1,
					lastReplyAt: REPLY_AT,
					fromCaller: true,
				},
			},
			{ id: "fact-org-1", learnedFrom: null },
		]);
	});

	it("mines on demand for the caller's organization with the write scope only", async () => {
		using sqlite = lessonDatabase();
		const startWorkflow = vi.fn(async () => ({ id: "instance-1" }));
		const result = await lessonClient(sqlite, {
			scope: "mcp:messaging.write",
			startWorkflow,
		}).mineSessionLessons({});
		// The distillation Workflow runs on its own; the mining run is done.
		expect(result.inProgress).toBeUndefined();
		await expect(
			lessonClient(sqlite, { startWorkflow }).mineSessionLessons({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(startWorkflow).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				params: { organizationId: ORG_1, scope: "lessons" },
			}),
		);
	});

	it("requires the messaging read scope", async () => {
		using sqlite = lessonDatabase();
		await expect(
			lessonClient(sqlite, { scope: "mcp:work.read" }).getSessionLessons({
				harness: "codex",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});

describe("getSessionLessons holdout and delivery log", () => {
	async function sessionIn(holdout: boolean): Promise<string> {
		for (let i = 0; ; i++) {
			const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
			if ((await isHoldoutSession(id)) === holdout) return id;
		}
	}

	it("withholds only learned lessons from a holdout session and logs both arms", async () => {
		using sqlite = lessonDatabase();
		seedReply(sqlite);
		sqlite.exec(`INSERT INTO memory_facts
			(id, organization_id, topic_key, content, fact_type, status, review_status, use_policy, metadata)
			VALUES
			('fact-written', '${ORG_1}', 'learning-feed:lesson:general:general:naming', 'Written lesson.', 'preference', 'active', 'confirmed', 'requires_user_confirmation', NULL),
			('fact-mined', '${ORG_1}', 'learning-feed:decision:general:general:communication', 'Mined lesson.', 'preference', 'active', 'confirmed', 'requires_user_confirmation',
			 '{"learningFeed":{"autoConfirmed":true,"scope":{"topic":"communication"},"evidence":${REPLY_EVIDENCE}}}')`);
		const client = lessonClient(sqlite);
		const deliveredId = await sessionIn(false);
		const delivered = await client.getSessionLessons({
			harness: "codex",
			sessionId: deliveredId,
		});
		expect(delivered.holdout).toBe(false);
		expect(lessonTexts(delivered)).toEqual([
			"Mined lesson.",
			"Written lesson.",
		]);
		const holdoutId = await sessionIn(true);
		const held = await client.getSessionLessons({
			harness: "codex",
			sessionId: holdoutId,
		});
		expect(held.holdout).toBe(true);
		expect(lessonTexts(held)).toEqual(["Written lesson."]);
		// Neither an anonymous delivery nor a retry should add a log row.
		await client.getSessionLessons({ harness: "codex" });
		await client.getSessionLessons({ harness: "codex", sessionId: holdoutId });
		const rows = sqlite
			.prepare(
				"SELECT thread_id, metadata FROM learning_interaction_events WHERE surface = 'lesson_delivery' AND event_kind = 'delivered'",
			)
			.all() as Array<{
			thread_id: string;
			metadata: string;
		}>;
		expect(rows.map((row) => row.thread_id).sort()).toEqual(
			[deliveredId, holdoutId].sort(),
		);
		const holdoutRow = rows.find((row) => row.thread_id === holdoutId)!;
		expect(JSON.parse(holdoutRow.metadata)).toMatchObject({
			holdout: true,
			lessonIds: ["fact-written"],
			measured: [
				{
					id: "fact-mined",
					topicKey: "learning-feed:decision:general:general:communication",
					subjects: ["communication"],
				},
			],
		});
	});
});
