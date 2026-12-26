import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { prefetchDecisionSources } from "./decision-source-prefetch";
import {
	decisionSourcesCurrent,
	decisionSourcesReview,
} from "./decision-sources";

const reviewRequest = {
	status: "open",
	kind: "question",
	targetType: "user",
	subject: "Review plan",
	prompt: "Is the plan ready?",
};

it("rejects a matching output revision when no revision is current", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	const id = "00000000-0000-4000-8000-000000000003";
	const revisionId = "00000000-0000-4000-8000-000000000009";
	await engine.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org')",
	);
	await engine.query(
		`INSERT INTO workspace_output_index
			(id,organization_id,workspace_id,output_id,revision,revision_id,is_current,output_kind,title,status,output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,revision_created_at,updated_at)
		VALUES ('historical','org','workspace',$1,1,$2,0,'document','Output','active','user','u','2026-01-01','user','u','2026-01-01','2026-01-01')`,
		[id, revisionId],
	);
	expect(
		await decisionSourcesCurrent(db, "org", {
			...reviewRequest,
			metadata: { decisionSources: [{ kind: "output", id, revisionId }] },
		}),
	).toBe(false);
});

it("reviews a page of changed Work citations with bounded reads", async () => {
	let reads = 0;
	const { db, engine, close } = await createMigratedPostgres(() => reads++);
	onTestFinished(close);
	const orgId = "org";
	const workId = "00000000-0000-4000-8000-000000000001";
	const latestFactsAt = "2026-01-03";
	const preview = "Latest facts " + "🔍".repeat(293) + " ";
	await engine.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org'), ('other','Other','other')",
	);
	await engine.query(
		"INSERT INTO work_items(id,org_id,title,version,admission_spec_revision,created_at) VALUES ($1,$2,'Source',1,'revision','2026-01-01')",
		[workId, orgId],
	);
	await engine.query(
		`INSERT INTO work_item_comments (id,org_id,work_item_id,author_type,author_id,body,metadata,created_at)
		VALUES
			('baseline',$1,$2,'user','reader','Original','{}','2026-01-01'),
			('facts-a',$1,$2,'user','reader','Earlier facts','{}',$4),
			('facts-z',$1,$2,'user','reader',$3,'{}',$4),
			('progress',$1,$2,'external_agent','agent','Progress','{"decisionImpact":"progress"}','2026-01-04'),
			('answer',$1,$2,'user','reader','Answer record','{"schema":"tedix.decision-answer.v1"}','2026-01-05'),
			('foreign','other',$2,'user','reader','Private','{}','2026-01-06')`,
		[orgId, workId, preview + "More facts", latestFactsAt],
	);

	const citeWork = (commentCount: number, version = 1) => ({
		decisionSources: [{ kind: "work", id: workId, version, commentCount }],
	});
	const agentRequest = {
		...reviewRequest,
		createdAt: "2026-01-02",
		creatorType: "external_agent",
		creatorId: "agent",
		metadata: citeWork(1),
	};
	const afterFacts = {
		...agentRequest,
		createdAt: latestFactsAt,
		metadata: citeWork(3),
	};
	const page = [
		agentRequest,
		afterFacts,
		{ ...afterFacts, creatorType: "user", creatorId: "reader" },
		{
			...afterFacts,
			createdAt: undefined,
			creatorType: "user",
			creatorId: "reader",
		},
		...Array.from({ length: 95 }, () => ({ ...agentRequest })),
		{ ...afterFacts, metadata: citeWork(3, 2) },
	];

	reads = 0;
	const prefetch = await prefetchDecisionSources(db, orgId, page);
	const reviews = await Promise.all(
		page.map((request) =>
			decisionSourcesReview(db, orgId, request, { prefetch }),
		),
	);
	expect(reads).toBeLessThanOrEqual(3);

	const updated = {
		current: false,
		reviewable: { through: latestFactsAt, note: preview },
	};
	expect(reviews).toEqual([
		updated,
		{ current: true },
		{ current: false, reviewable: { through: "2026-01-04", note: "Progress" } },
		{
			current: false,
			reviewable: { through: "2026-01-05", note: "Answer record" },
		},
		...Array.from({ length: 95 }, () => updated),
		{ current: false, cause: "changed_sources" },
	]);
	for (const options of [{}, { prefetch }]) {
		expect(
			await decisionSourcesReview(db, orgId, agentRequest, {
				...options,
				reviewedThrough: "2026-01-02",
			}),
		).toEqual(updated);
		expect(
			await decisionSourcesReview(db, orgId, agentRequest, {
				...options,
				reviewedThrough: latestFactsAt,
			}),
		).toEqual({ current: true });
	}
});
