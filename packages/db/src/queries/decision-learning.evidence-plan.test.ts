import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import { getDecisionLabelEvidence } from "./decision-learning";

const params = {
	organizationId: "org-example",
	actorId: "ada",
	cardId: "card-example",
	receiptId: "receipt-example",
	exposureId: "exposure-example",
	decidedAt: "2026-01-01T00:00:00Z",
	until: "2026-01-03T00:00:00Z",
};

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		`INSERT INTO organizations (id, name, slug) VALUES ('org-example', 'org-example', 'org-example'), ('org-other', 'org-other', 'org-other'); INSERT INTO tedis (id,organization_id,name,slug) VALUES ('worker','org-example','Worker','worker');`,
	);
	const event = `INSERT INTO learning_interaction_events
		(id,organization_id,actor_type,client_event_id,event_kind,scope_kind,scope_id,surface,target_id,occurred_at)
		VALUES ($1,$2,'user',$3,'accepted','personal','ada','decision_capture',$4,'2026-01-02')`;
	const fact = `INSERT INTO memory_facts
		(id,organization_id,content,fact_type,tedi_id,visibility,metadata,created_at,archived_at,valid_to)
		VALUES ($1,$2,'Example lesson','knowledge',$3,$4,$5,$6,$7,$8)`;
	return {
		db,
		event(id: string, org = params.organizationId, target = params.cardId) {
			return engine.query(event, [id, org, id, target]);
		},
		fact(
			id: string,
			options: {
				org?: string;
				owner?: string;
				evidence?: string[] | null;
				tedi?: string | null;
				visibility?: string;
				at?: string;
				archived?: string | null;
				validTo?: string | null;
			} = {},
		) {
			return engine.query(fact, [
				id,
				options.org ?? params.organizationId,
				options.tedi ?? null,
				options.visibility ?? "private",
				{
					learningFeed: {
						ownerUserId: options.owner,
						evidenceEventIds: options.evidence,
					},
				},
				options.at ?? "2026-01-02T00:00:00Z",
				options.archived ?? null,
				options.validTo ?? null,
			]);
		},
	};
}

it("keeps complete historical evidence and the existing tenant, owner and date fences", async () => {
	const f = await fixture();
	await f.event("matching");
	await f.event("wrong-target", params.organizationId, "another-card");
	await f.event("foreign", "org-other");
	for (const id of [
		"owned",
		"duplicates",
		"archived",
		"invalidated",
		"at-until",
	])
		await f.fact(id, {
			owner: "ada",
			evidence: id === "duplicates" ? ["matching", "matching"] : ["matching"],
			archived: id === "archived" ? "2026-01-02" : null,
			validTo: id === "invalidated" ? "2026-01-02" : null,
			at: id === "at-until" ? params.until : undefined,
		});
	await f.fact("legacy-human", { evidence: ["matching"] });
	await f.fact("org-shared", {
		owner: "grace",
		visibility: "org",
		evidence: ["matching"],
	});
	await f.fact("private-other", {
		owner: "grace",
		tedi: "worker",
		evidence: ["matching"],
	});
	await f.fact("foreign-fact", {
		org: "org-other",
		owner: "ada",
		evidence: ["matching"],
	});
	await f.fact("foreign-evidence", { owner: "ada", evidence: ["foreign"] });
	await f.fact("other-target", { owner: "ada", evidence: ["wrong-target"] });
	await f.fact("missing-evidence", { owner: "ada" });
	await f.fact("empty-evidence", { owner: "ada", evidence: [] });
	await f.fact("null-evidence", { owner: "ada", evidence: null });
	await f.fact("at-decision", {
		owner: "ada",
		evidence: ["matching"],
		at: params.decidedAt,
	});
	await f.fact("after-until", {
		owner: "ada",
		evidence: ["matching"],
		at: "2026-01-04",
	});
	const evidence = await getDecisionLabelEvidence(f.db, params);
	expect(evidence.lessons.map((row) => row.id).sort()).toEqual([
		"archived",
		"at-until",
		"duplicates",
		"invalidated",
		"legacy-human",
		"org-shared",
		"owned",
	]);
});
