import { expect, it, onTestFinished } from "vite-plus/test";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { createMigratedPostgres } from "../../test/test-postgres";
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

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO users (id,email) VALUES ('person','person@example.test');
		INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('foreign','Foreign','foreign');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','org','P','Project','${now}'),('foreign-project','foreign','F','Foreign','${now}');
		INSERT INTO work_items(id,org_id,project_id,title,created_at,disposition,admission_spec_revision) VALUES ('work','org','project','Work','${now}','accepted','revision-1');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('member','org','person','person','person@example.test','active'),('foreign-member','foreign','person','person','person@example.test','active');`);
	const insert = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_interactions(id,org_id,work_item_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		VALUES ($1, $2, $3, $4, 'question', 'Review changed decision facts', 'Review only', 'system', 'tedix', 'user', 'person', $5, $6)`,
			params,
		);
	await insert("original", "org", "work", null, now, {});
	const addReview = (
		id: string,
		org = "org",
		metadata: Record<string, unknown> = {},
	) =>
		insert(id, org, null, org === "org" ? "project" : "foreign-project", now, {
			decisionDeck: envelope,
			replacesDecisionId: "original",
			...metadata,
		});
	await addReview("review");
	const state = async (id: string) =>
		(
			await engine.query(
				"SELECT status, version::int FROM work_interactions WHERE id=$1",
				[id],
			)
		).rows[0];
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
		engine,
		db,
		addReview,
		state,
		answer,
		openInboxIds,
	};
}

it.each(["resolved", "cancelled"])(
	"retires follow-ups when their earlier card is %s",
	async (status) => {
		const { db, state, answer } = await fixture();
		if (status === "resolved") await answer("original");
		else
			await cancelWorkInteraction(db, {
				...scope,
				interactionId: "original",
				expectedVersion: 1,
				actor,
			});
		expect(await state("review")).toEqual({ status: "cancelled", version: 2 });
	},
);

it.each(["completed", "cancelled"])(
	"retires project-filed follow-ups when original Work is %s",
	async (disposition) => {
		const { db, state } = await fixture();
		const params = { orgId: scope.orgId, workItemId: "work", actor };
		if (disposition === "completed")
			await completeWorkItem(db, { ...params, completedAt: now });
		else await cancelWorkItem(db, { ...params, cancelledAt: now });
		expect(await state("original")).toMatchObject({ status: "open" });
		expect(await state("review")).toMatchObject({ status: "cancelled" });
	},
);

it("retires legacy reviews explicitly without crossing tenants or closing protected cards", async () => {
	const { engine, db, addReview, state, openInboxIds } = await fixture();
	await addReview("foreign-original", "foreign");
	await addReview("foreign-review", "foreign", {
		replacesDecisionId: "foreign-original",
	});
	await addReview("protected-review", "org", {
		decisionDeck: { ...envelope, protectedEffects: ["money"] },
	});
	await addReview("effect-review", "org", {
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
	await engine.exec(`UPDATE work_items SET disposition='cancelled',version=2,cancelled_at='${now}' WHERE id='work';
		UPDATE work_interactions SET status='cancelled',version=2,cancelled_at='${now}',resolution_fence='foreign-fence' WHERE id='foreign-original'`);
	await engine.exec("BEGIN READ ONLY");
	try {
		await openInboxIds();
		expect(await state("review")).toMatchObject({ status: "open" });
	} finally {
		await engine.exec("ROLLBACK");
	}

	expect(await retireDecisionReviews(db, scope)).toBe(1);
	expect(await retireDecisionReviews(db, scope)).toBe(0);
	expect(await state("review")).toMatchObject({ status: "cancelled" });
	for (const id of ["foreign-review", "protected-review", "effect-review"])
		expect(await state(id)).toMatchObject({ status: "open" });
	expect(
		(
			await engine.query(
				"SELECT resource_id FROM audit_events WHERE action='decision.review.retired'",
			)
		).rows,
	).toEqual([{ resource_id: "review" }]);
});

it("agent dismissal closes the review and original, with a version fence and actual actor receipt", async () => {
	const { engine, db, state } = await fixture();
	expect(
		await retireDecisionReviews(db, {
			...scope,
			dismiss: { ...dismiss, version: 2 },
		}),
	).toBe(0);
	expect(await state("original")).toMatchObject({ status: "open" });

	expect(await retireDecisionReviews(db, { ...scope, dismiss })).toBe(1);
	expect(await state("original")).toMatchObject({ status: "cancelled" });
	expect(await state("review")).toMatchObject({ status: "cancelled" });
	expect(
		(
			await engine.query(
				"SELECT actor_id, actor_type FROM audit_events WHERE resource_id='review'",
			)
		).rows,
	).toEqual([{ actor_id: "executor", actor_type: "external_agent" }]);
	expect(
		(await engine.query("SELECT id FROM work_interaction_responses")).rows,
	).toEqual([]);
});

it.each(["answer", "dismiss"])(
	"rolls back %s and original retirement when its audit receipt fails",
	async (mode) => {
		const { engine, db, state, answer } = await fixture();
		await engine.exec(
			"ALTER TABLE audit_events ADD CONSTRAINT reject_retirement CHECK (action<>'decision.superseded')",
		);
		await expect(
			mode === "answer"
				? answer("review")
				: retireDecisionReviews(db, { ...scope, dismiss }),
		).rejects.toThrow();
		for (const id of ["original", "review"])
			expect(await state(id)).toEqual({ status: "open", version: 1 });
		expect(
			(await engine.query("SELECT id FROM work_interaction_responses")).rows,
		).toEqual([]);
		expect(
			(
				await engine.query(
					"SELECT id FROM audit_events WHERE resource_id IN ('original','review')",
				)
			).rows,
		).toEqual([]);
	},
);

it("retires the original when its review is answered", async () => {
	const { engine, state, answer } = await fixture();
	await answer("review");
	expect(await state("original")).toEqual({ status: "cancelled", version: 2 });
	expect(
		(
			await engine.query(
				"SELECT actor_id FROM audit_events WHERE resource_id='original' AND action='decision.superseded'",
			)
		).rows[0],
	).toEqual({ actor_id: "person" });
});

it.each(["resolved", "cancelled"])(
	"hides an open original after a legacy review was %s",
	async (status) => {
		const { engine, addReview, openInboxIds } = await fixture();
		// Legacy review closures left the original open in storage.
		const cancelReview = (...params: unknown[]) =>
			engine.query(
				`UPDATE work_interactions
			SET status='cancelled',version=2,cancelled_at=$1,resolution_fence=$2 WHERE id=$3`,
				params,
			);
		await addReview("foreign-review", "foreign");
		await cancelReview(now, "foreign-fence", "foreign-review");
		expect(await openInboxIds()).toContain("original");

		if (status === "cancelled")
			await cancelReview(now, "legacy-fence", "review");
		else
			await engine.query(
				`INSERT INTO work_interaction_responses
					(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at)
					VALUES ('legacy-answer','org','review',2,'legacy-fence','user','person','Reviewed','answer',true,$1)`,
				[now],
			);
		expect(await openInboxIds()).not.toContain("original");
	},
);
