import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { memoryFacts } from "../schema/memory-facts";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { listApprovedAgentLessons } from "./memory-graph/agent-lessons";
import {
	listApprovedLessonsForComparison,
	listArchivedLearningFeedLessons,
	listArchivedLearningFeedLessonsForOwner,
	listCurrentLearningFeedLessons,
	listCurrentLessonsForComparison,
	listStaleLearningFeedLessons,
} from "./memory-graph/learning-feed-lessons";

const scope = { organizationId: "org-1" };
const prefix = "learning-feed:decision:";
const owner = "user-a";
const older = "2026-06-01T00:00:00.000Z";
const newer = "2026-10-01T00:00:00.000Z";

type Seed = {
	id: string;
	org?: string;
	topicKey?: string | null;
	tediId?: string | null;
	status?: string;
	reviewStatus?: string;
	usePolicy?: string;
	archivedAt?: string | null;
	validTo?: string | null;
	confidence?: number;
	visibility?: string | null;
	ownerUserId?: string;
	lastEventAt?: string;
	updatedAt?: string;
	evidence?: Record<string, unknown>;
};

function seed(seeds: Seed[]) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(schemaDdl(memoryFacts));
	const insert = sqlite.prepare(`
		INSERT INTO memory_facts
			(id, organization_id, topic_key, tedi_id, content, fact_type, confidence,
			 status, review_status, use_policy, archived_at, valid_to, metadata,
			 visibility, updated_at)
		VALUES (?, ?, ?, ?, ?, 'preference', ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	for (const fact of seeds) {
		insert.run(
			fact.id,
			fact.org ?? scope.organizationId,
			fact.topicKey === undefined ? `${prefix}${fact.id}` : fact.topicKey,
			fact.tediId ?? null,
			`content ${fact.id}`,
			fact.confidence ?? 0.8,
			fact.status ?? "active",
			fact.reviewStatus ?? "confirmed",
			fact.usePolicy ?? "requires_user_confirmation",
			fact.archivedAt ?? null,
			fact.validTo ?? null,
			JSON.stringify({
				learningFeed: {
					scope: { repo: "tedix" },
					...(fact.ownerUserId ? { ownerUserId: fact.ownerUserId } : {}),
					...(fact.lastEventAt ? { lastEventAt: fact.lastEventAt } : {}),
					...(fact.evidence ? { evidence: fact.evidence } : {}),
				},
			}),
			fact.visibility === undefined ? "org" : fact.visibility,
			fact.updatedAt ?? newer,
		);
	}
	return createDbClient(createD1Facade(sqlite));
}

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

it("bounds approved lesson reads with and without an explicit limit", async () => {
	const db = seed(
		Array.from({ length: 501 }, (_, id) => ({ id: `lesson-${id}` })),
	);
	for (const read of [
		listApprovedAgentLessons,
		listApprovedLessonsForComparison,
	]) {
		expect(await read(db, scope, prefix)).toHaveLength(200);
		expect(await read(db, scope, prefix, { limit: 0 })).toHaveLength(1);
		expect(await read(db, scope, prefix, { limit: 10_000 })).toHaveLength(500);
	}
});

it("limits lesson reads to the latest updates, breaking ties by descending ID", async () => {
	const topicKey = `${prefix}ordering`;
	const limit = 2;
	const lessons = [
		{ id: "zzz", updatedAt: older },
		{ id: "a", updatedAt: newer },
		{ id: "z", updatedAt: newer },
		{ id: "b", updatedAt: newer },
	].map((lesson) => ({
		...lesson,
		topicKey,
		ownerUserId: owner,
		lastEventAt: older,
	}));
	const db = seed([
		...lessons,
		...lessons.map((lesson) => ({
			...lesson,
			id: `archived-${lesson.id}`,
			archivedAt: newer,
		})),
	]);
	const latest = ["z", "b"];
	expect(
		ids(await listCurrentLearningFeedLessons(db, scope, prefix, limit)),
	).toEqual(latest);
	expect(
		ids(await listCurrentLessonsForComparison(db, scope, prefix, owner, limit)),
	).toEqual(latest);
	expect(
		ids(await listStaleLearningFeedLessons(db, scope, prefix, newer, limit)),
	).toEqual(latest);
	expect(
		ids(await listArchivedLearningFeedLessons(db, scope, topicKey, limit)),
	).toEqual(["archived-z", "archived-b"]);
});

it("keeps approved agent lessons within the organization, topic and approval policy", async () => {
	const db = seed([
		{ id: "approved", confidence: 0.9 },
		{ id: "instruction", usePolicy: "can_use_as_instruction" },
		{ id: "pending", reviewStatus: "pending" },
		{ id: "probation", status: "probation" },
		{ id: "evidence", usePolicy: "can_use_as_evidence" },
		{ id: "barred", usePolicy: "do_not_inject_automatically" },
		{ id: "archived", archivedAt: newer },
		{ id: "invalidated", validTo: newer },
		{ id: "tedi-only", tediId: "tedi-1" },
		{ id: "near-prefix", topicKey: "learning-feed:decisions" },
		{ id: "other-org", org: "org-2" },
	]);
	expect(ids(await listApprovedAgentLessons(db, scope, prefix))).toEqual([
		"approved",
		"instruction",
	]);
});

it("shares public agent lessons but delivers private lessons only to their owner", async () => {
	const mine = { visibility: "private", ownerUserId: owner };
	const db = seed([
		{ id: "legacy", confidence: 0.9, visibility: null },
		{ id: "mine", ...mine },
		{ id: "mine-routed", ...mine, confidence: 0.7, tediId: "tedi-cto" },
		{ id: "theirs", visibility: "private", ownerUserId: "user-b" },
		{ id: "widened", ownerUserId: "user-b", confidence: 0.5 },
	]);
	const read = (viewerUserId?: string, personalOnly?: boolean) =>
		listApprovedAgentLessons(db, scope, prefix, { viewerUserId, personalOnly });

	expect(ids(await read(owner))).toEqual([
		"legacy",
		"mine",
		"mine-routed",
		"widened",
	]);
	expect(ids(await read())).toEqual(["legacy", "widened"]);
	expect(ids(await read(owner, true))).toEqual(["mine", "mine-routed"]);
	expect(await read(undefined, true)).toEqual([]);
});

it("compares the owner's current lessons and visible approved lessons", async () => {
	const evidence = {
		version: 1,
		sources: [{ kind: "correction", id: "event-1", quote: "q" }],
	};
	const db = seed([
		{
			id: "mine",
			visibility: "private",
			ownerUserId: owner,
			reviewStatus: "pending",
			lastEventAt: newer,
			evidence,
		},
		{ id: "theirs", visibility: "private", ownerUserId: "user-b" },
		{ id: "team" },
	]);
	expect(
		await listCurrentLessonsForComparison(db, scope, prefix, owner),
	).toEqual([
		{
			id: "mine",
			content: "content mine",
			metadata: { learningFeed: { scope: { repo: "tedix" }, evidence } },
		},
	]);
	expect(
		ids(
			await listApprovedLessonsForComparison(db, scope, prefix, {
				viewerUserId: owner,
			}),
		),
	).toEqual(["team"]);
});

it("lists only stale decisions and keeps archived decisions scoped to their owner", async () => {
	const archive = { lastEventAt: older, archivedAt: newer };
	const db = seed([
		{ id: "old", ownerUserId: owner, lastEventAt: older },
		{ id: "fresh", lastEventAt: newer },
		{ id: "undated" },
		{ id: "mine-archived", ownerUserId: owner, ...archive },
		{ id: "theirs-archived", ownerUserId: "user-b", ...archive },
		{ id: "foreign-archived", org: "org-2", ownerUserId: owner, ...archive },
		{ id: "invalidated", lastEventAt: older, validTo: newer },
		{ id: "foreign", org: "org-2", lastEventAt: older },
		{ id: "other-topic", topicKey: "org:x.state", lastEventAt: older },
	]);
	const cutoff = "2026-07-09T00:00:00.000Z";
	expect(
		ids(await listStaleLearningFeedLessons(db, scope, prefix, cutoff)),
	).toEqual(["old"]);
	expect(
		ids(
			await listArchivedLearningFeedLessonsForOwner(db, scope, prefix, owner),
		),
	).toEqual(["mine-archived"]);
});
