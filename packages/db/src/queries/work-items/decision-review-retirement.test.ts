import { expect, it, onTestFinished } from "vite-plus/test";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { cancelWorkItem } from "./work-item-cancel";
import { completeWorkItem } from "./work-item-complete";
import { cancelWorkInteraction } from "./interaction-transitions";
import { respondToWorkInteraction } from "./interaction-responses";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { retireDecisionReviews } from "./decision-review-retirement";

const now = "2026-10-27T08:00:00.000Z";
const envelope = DecisionEnvelopeSchema.parse({
	version: 1,
	kind: "question",
	classId: "decision-facts-changed",
	proposal: "Review updated facts",
	whyNow: "Facts changed",
	recommendation: "Request an updated proposal",
	reversibility: "two_way",
	protectedEffects: [],
	blastRadius: "Review only",
	confidence: null,
	costOfWaiting: "Earlier action stays blocked",
	reasoning: "The facts changed",
	options: [
		{
			id: "review",
			label: "Reviewed",
			intent: "approve",
			consequence: "Record review",
			cost: "No action approved",
		},
		{
			id: "dismiss",
			label: "Not needed",
			intent: "reject",
			consequence: "Close this review",
			cost: "No action approved",
		},
	],
});

const scope = { orgId: "org", now };
const actor = { type: "system" as const, id: "tedix" };
const dismiss = {
	id: "review",
	version: 1,
	actorType: "external_agent",
	actorId: "executor",
	note: "No updated proposal needed",
};

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('foreign','Foreign','foreign');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','org','P','Project','${now}'),('foreign-project','foreign','F','Foreign','${now}');
		INSERT INTO work_items(id,org_id,project_id,title,created_at,disposition,admission_spec_revision) VALUES ('work','org','project','Work','${now}','accepted','revision-1');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('member','org','person','person','person@example.test','active'),('foreign-member','foreign','person','person','person@example.test','active');`);
	const insert =
		sqlite.prepare(`INSERT INTO work_interactions(id,org_id,work_item_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		VALUES (?, ?, ?, ?, 'question', 'Review changed decision facts', 'Review only', 'system', 'tedix', 'user', 'person', ?, ?)`);
	insert.run("original", "org", "work", null, now, "{}");
	const addReview = (
		id: string,
		org = "org",
		metadata: Record<string, unknown> = {},
	) =>
		insert.run(
			id,
			org,
			null,
			org === "org" ? "project" : "foreign-project",
			now,
			JSON.stringify({
				decisionDeck: envelope,
				replacesDecisionId: "original",
				...metadata,
			}),
		);
	addReview("review");
	const db = createDbQueryClient(createD1Facade(sqlite));
	const interactionState = sqlite.prepare(
		"SELECT status, version FROM work_interactions WHERE id = ?",
	);
	const answer = (interactionId: string) =>
		respondToWorkInteraction(db, {
			...scope,
			id: `${interactionId}-answer`,
			interactionId,
			expectedVersion: 1,
			responder: { type: "user", id: "person" },
			responseKind: "answer",
			body: "Reviewed",
			resolvesRequest: true,
		});
	const openInboxIds = async () => {
		const { data } = await listWorkInteractionInbox(db, {
			orgId: scope.orgId,
			targetType: "user",
			targetId: "person",
			states: ["open"],
			observedAt: now,
		});
		return data.map(({ request }) => request.id);
	};
	return {
		sqlite,
		db,
		addReview,
		state: (id: string) => interactionState.get(id),
		answer,
		openInboxIds,
	};
}

it.each(["resolved", "cancelled"])(
	"retires follow-ups when their earlier card is %s",
	async (status) => {
		const { db, state, answer } = fixture();
		if (status === "resolved") await answer("original");
		else
			await cancelWorkInteraction(db, {
				...scope,
				interactionId: "original",
				expectedVersion: 1,
				actor,
			});
		expect(state("review")).toEqual({ status: "cancelled", version: 2 });
	},
);

it.each(["completed", "cancelled"])(
	"retires project-filed follow-ups when original Work is %s",
	async (disposition) => {
		const { db, state } = fixture();
		const params = { orgId: scope.orgId, workItemId: "work", actor };
		if (disposition === "completed")
			await completeWorkItem(db, { ...params, completedAt: now });
		else await cancelWorkItem(db, { ...params, cancelledAt: now });
		expect(state("original")).toMatchObject({ status: "open" });
		expect(state("review")).toMatchObject({ status: "cancelled" });
	},
);

it("retires legacy reviews explicitly without crossing tenants or closing protected cards", async () => {
	const { sqlite, db, addReview, state, openInboxIds } = fixture();
	addReview("foreign-original", "foreign");
	addReview("foreign-review", "foreign", {
		replacesDecisionId: "foreign-original",
	});
	addReview("protected-review", "org", {
		decisionDeck: { ...envelope, protectedEffects: ["money"] },
	});
	addReview("effect-review", "org", {
		decisionDeck: {
			...envelope,
			options: [
				{
					...envelope.options[0],
					effect: {
						kind: "publish_docs",
						siteId: "11111111-1111-4111-8111-111111111111",
						buildId: "11111111-1111-4111-8111-111111111111",
					},
				},
				envelope.options[1],
			],
		},
	});
	sqlite.exec(`UPDATE work_items SET disposition='cancelled',version=2,cancelled_at='${now}' WHERE id='work';
		UPDATE work_interactions SET status='cancelled',version=2,cancelled_at='${now}',resolution_fence='foreign-fence' WHERE id='foreign-original';
		PRAGMA query_only = ON`);
	await openInboxIds();
	expect(state("review")).toMatchObject({ status: "open" });
	sqlite.exec("PRAGMA query_only = OFF");

	expect(await retireDecisionReviews(db, scope)).toBe(1);
	expect(await retireDecisionReviews(db, scope)).toBe(0);
	expect(state("review")).toMatchObject({ status: "cancelled" });
	for (const id of ["foreign-review", "protected-review", "effect-review"])
		expect(state(id)).toMatchObject({ status: "open" });
	expect(
		sqlite
			.prepare(
				"SELECT resource_id FROM audit_events WHERE action='decision.review.retired'",
			)
			.all(),
	).toEqual([{ resource_id: "review" }]);
});

it("agent dismissal closes the review and original, with a version fence and actual actor receipt", async () => {
	const { sqlite, db, state } = fixture();
	expect(
		await retireDecisionReviews(db, {
			...scope,
			dismiss: { ...dismiss, version: 2 },
		}),
	).toBe(0);
	expect(state("original")).toMatchObject({ status: "open" });

	expect(await retireDecisionReviews(db, { ...scope, dismiss })).toBe(1);
	expect(state("original")).toMatchObject({ status: "cancelled" });
	expect(state("review")).toMatchObject({ status: "cancelled" });
	expect(
		sqlite
			.prepare(
				"SELECT actor_id, actor_type FROM audit_events WHERE resource_id='review'",
			)
			.all(),
	).toEqual([{ actor_id: "executor", actor_type: "external_agent" }]);
	expect(
		sqlite.prepare("SELECT id FROM work_interaction_responses").all(),
	).toEqual([]);
});

it.each(["answer", "dismiss"])(
	"rolls back %s and original retirement when its audit receipt fails",
	async (mode) => {
		const { sqlite, db, state, answer } = fixture();
		sqlite.exec(
			"CREATE TRIGGER reject_retirement BEFORE INSERT ON audit_events WHEN NEW.action='decision.superseded' BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END",
		);
		await expect(
			mode === "answer"
				? answer("review")
				: retireDecisionReviews(db, { ...scope, dismiss }),
		).rejects.toThrow();
		for (const id of ["original", "review"])
			expect(state(id)).toEqual({ status: "open", version: 1 });
		expect(
			sqlite.prepare("SELECT id FROM work_interaction_responses").all(),
		).toEqual([]);
		expect(
			sqlite
				.prepare(
					"SELECT id FROM audit_events WHERE resource_id IN ('original','review')",
				)
				.all(),
		).toEqual([]);
	},
);

it("retires the original when its review is answered", async () => {
	const { sqlite, state, answer } = fixture();
	await answer("review");
	expect(state("original")).toEqual({ status: "cancelled", version: 2 });
	expect(
		sqlite
			.prepare(
				"SELECT actor_id FROM audit_events WHERE resource_id='original' AND action='decision.superseded'",
			)
			.get(),
	).toEqual({ actor_id: "person" });
});

it.each(["resolved", "cancelled"])(
	"hides an open original after a legacy review was %s",
	async (status) => {
		const { sqlite, addReview, openInboxIds } = fixture();
		// Legacy review closures left the original open in storage.
		const cancelReview = sqlite.prepare(`UPDATE work_interactions
			SET status='cancelled',version=2,cancelled_at=?,resolution_fence=? WHERE id=?`);
		addReview("foreign-review", "foreign");
		cancelReview.run(now, "foreign-fence", "foreign-review");
		expect(await openInboxIds()).toContain("original");

		if (status === "cancelled") cancelReview.run(now, "legacy-fence", "review");
		else
			sqlite
				.prepare(`INSERT INTO work_interaction_responses
					(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at)
					VALUES ('legacy-answer','org','review',2,'legacy-fence','user','person','Reviewed','answer',1,?)`)
				.run(now);
		expect(await openInboxIds()).not.toContain("original");
	},
);
