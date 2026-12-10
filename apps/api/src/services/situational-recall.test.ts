import { expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import type { BaseContext } from "../rpc/orpc";
import {
	recallDispatchBrief,
	recordIncident,
	updateTriggers,
} from "./situational-recall";
const { model } = vi.hoisted(() => ({ model: vi.fn() }));
vi.mock("./lesson-distiller", () => ({ runDistillModel: model }));
const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";
const lesson = "33333333-3333-4333-8333-333333333333";
function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO projects (id,org_id,key,name,created_at) VALUES (?,?,?,?,?)",
		)
		.run(project, org, "EX", "Example", "2026-01-01T00:00:00Z");
	sqlite
		.prepare(
			"INSERT INTO memory_facts (id,organization_id,topic_key,content,fact_type,status,review_status,use_policy,created_at,metadata) VALUES (?,?,?,?,?,?,?,?,?,?)",
		)
		.run(
			lesson,
			org,
			"learning-feed:example",
			"Check the companion configuration.",
			"preference",
			"active",
			"confirmed",
			"can_use_as_instruction",
			"2026-01-01T00:00:00Z",
			JSON.stringify({
				learningFeed: {
					scope: { repo: "general", harness: "general", topic: "general" },
				},
			}),
		);
	const context = {
		db: createDbClient(createD1Facade(sqlite)),
		authType: "user",
		user: { sub: "example-user" },
		env: {},
	} as BaseContext;
	return { sqlite, context };
}
it("prefixes a dispatched lane without hooks and never shares a sender's private lesson", async () => {
	const { context, sqlite } = fixture();
	await updateTriggers(context, org, lesson, {
		pathGlobs: ["apps/*/worker.jsonc"],
	});
	sqlite
		.prepare(
			"INSERT INTO memory_facts (id,organization_id,topic_key,content,fact_type,status,review_status,use_policy,visibility,metadata) VALUES (?,?,?,?,?,?,?,?,?,?)",
		)
		.run(
			"private",
			org,
			"learning-feed:private",
			"Private sender preference.",
			"preference",
			"active",
			"confirmed",
			"can_use_as_instruction",
			"private",
			JSON.stringify({
				learningFeed: {
					ownerUserId: "example-user",
					triggers: { keywords: ["worker"] },
				},
			}),
		);
	const result = await recallDispatchBrief(context, org, {
		brief: "Edit apps/example/worker.jsonc",
		harness: "codex",
		targetUserId: "other-user",
	});
	expect(result.prompt).toContain("Confirm you applied");
	expect(result.prompt).not.toContain("Private sender preference");
	expect(result.lessonRecall.lessonIds).toEqual([lesson]);
});

it("reuses an opaque incident's lesson link across harnesses without exposing another reporter's personal incident", async () => {
	const { context } = fixture();
	const first = {
		eventId: "opaque-first",
		reason: "Provider plan rejected",
		occurredAt: "2026-10-17T00:00:00Z",
		lessonIds: [lesson],
		projectId: project,
		actor: {
			sessionId: "codex:first",
			harness: "codex",
			hookTrust: "trusted" as const,
			dispatchPath: "example",
			delivery: "observed" as const,
		},
	};
	expect((await recordIncident(context, org, first)).workItemIds).toEqual([]);
	const again = {
		...first,
		eventId: "opaque-again",
		occurredAt: "2026-10-17T00:01:00Z",
		lessonIds: [],
		actor: {
			...first.actor,
			sessionId: "claude:second",
			harness: "claude-code",
			hookTrust: "unknown" as const,
			delivery: "absent" as const,
		},
	};
	const recurrence = await recordIncident(context, org, again);
	expect(recurrence.lessonIds).toEqual([lesson]);
	expect(recurrence.workItemIds).toHaveLength(1);
	const otherReporter = {
		...context,
		user: { sub: "other-user" },
	} as BaseContext;
	const privateLink = await recordIncident(otherReporter, org, {
		...again,
		eventId: "other-reporter",
		actor: { ...again.actor, sessionId: "other-session" },
	});
	expect(privateLink.lessonIds).toEqual([]);
	expect(privateLink.workItemIds).toEqual([]);
	const machine = {
		...context,
		authType: "apikey",
		user: undefined,
		apiKey: { id: "example-key" },
	} as BaseContext;
	const machineLink = await recordIncident(machine, org, {
		...again,
		eventId: "machine-reporter",
		actor: { ...again.actor, sessionId: "machine-session" },
	});
	expect(machineLink.lessonIds).toEqual([]);
	expect(machineLink.workItemIds).toEqual([]);
});
