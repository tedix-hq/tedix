import { expect, it, onTestFinished } from "vite-plus/test";
import { prefetchDecisionSources } from "./decision-source-prefetch";
import {
	decisionSourcesCurrent,
	decisionSourcesReview,
} from "./decision-sources";
import { createMigratedPostgres } from "../../test/test-postgres";

it.each([
	[
		"00000000-0000-4000-8000-000000000001",
		"00000000-0000-4000-8000-000000000006",
		true,
	],
	[
		"00000000-0000-4000-8000-000000000001",
		"00000000-0000-4000-8000-000000000007",
		false,
	],
	[
		"00000000-0000-4000-8000-000000000002",
		"00000000-0000-4000-8000-000000000008",
		false,
	],
	[
		"00000000-0000-4000-8000-000000000003",
		"00000000-0000-4000-8000-000000000009",
		false,
	],
	[
		"00000000-0000-4000-8000-000000000004",
		"00000000-0000-4000-8000-000000000010",
		false,
	],
	[
		"00000000-0000-4000-8000-000000000005",
		"00000000-0000-4000-8000-000000000011",
		false,
	],
] as const)(
	"checks indexed output %s pinned to %s",
	async (id, revisionId, expected) => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(`
	INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org'), ('other','Other','other');
	INSERT INTO workspace_output_index (id,organization_id,workspace_id,output_id,revision,revision_id,is_current,output_kind,title,status,output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,revision_created_at,updated_at)
	SELECT v.id,v.org,'workspace',v.output_id,v.revision,v.revision_id,v.is_current,'document','Output',v.status,'user','u','2026-01-01','user','u','2026-01-01','2026-01-01'
	FROM (VALUES
	('a','00000000-0000-4000-8000-000000000001','org','00000000-0000-4000-8000-000000000007','active',0,1),
	('b','00000000-0000-4000-8000-000000000001','org','00000000-0000-4000-8000-000000000006','active',1,2),
	('c','00000000-0000-4000-8000-000000000002','org','00000000-0000-4000-8000-000000000008','archived',1,1),
	('d','00000000-0000-4000-8000-000000000003','org','00000000-0000-4000-8000-000000000009','active',0,1),
	('e','00000000-0000-4000-8000-000000000004','other','00000000-0000-4000-8000-000000000010','active',1,1)
	) AS v(id,output_id,org,revision_id,status,is_current,revision);
	`);
		expect(
			await decisionSourcesCurrent(db, "org", {
				status: "open",
				kind: "question",
				targetType: "user",
				subject: "Review plan",
				prompt: "Is the plan ready?",
				metadata: { decisionSources: [{ kind: "output", id, revisionId }] },
			}),
		).toBe(expected);
	},
);

it("batches changed Work citations without changing progress, review and tenant boundaries", async () => {
	const statements: string[] = [];
	const { db, engine, close } = await createMigratedPostgres((query) =>
		statements.push(query),
	);
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org'), ('other','Other','other')",
	);
	const orgId = "org";
	const workId = "00000000-0000-4000-8000-000000000001";
	await engine.query(
		"INSERT INTO work_items(id,org_id,title,version,admission_spec_revision,created_at) VALUES ($1,$2,'Source',1,'revision','2026-01-01')",
		[workId, orgId],
	);
	const comment = (...params: unknown[]) =>
		engine.query(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
			params,
		);
	await comment(
		"baseline",
		orgId,
		workId,
		"user",
		"reader",
		"Original",
		{},
		"2026-01-01",
	);
	await comment(
		"facts-a",
		orgId,
		workId,
		"user",
		"reader",
		"Earlier facts",
		{},
		"2026-01-03",
	);
	await comment(
		"facts-z",
		orgId,
		workId,
		"user",
		"reader",
		"Latest facts " + "🔍".repeat(600),
		{},
		"2026-01-03",
	);
	await comment(
		"progress",
		orgId,
		workId,
		"external_agent",
		"agent",
		"Progress",
		{ decisionImpact: "progress" },
		"2026-01-04",
	);
	await comment(
		"answer",
		orgId,
		workId,
		"user",
		"reader",
		"Answer record",
		{ schema: "tedix.decision-answer.v1" },
		"2026-01-05",
	);
	await comment(
		"foreign",
		"other",
		workId,
		"user",
		"reader",
		"Private",
		{},
		"2026-01-06",
	);
	const requests = Array.from({ length: 100 }, (_, index) => ({
		status: "open",
		targetType: "user",
		kind: "question",
		subject: "Review",
		prompt: "Ready?",
		createdAt:
			index % 4 === 0
				? undefined
				: index % 4 === 1
					? "2026-01-02"
					: "2026-01-03",
		creatorType: index % 2 ? "external_agent" : "user",
		creatorId: index % 2 ? "agent" : "reader",
		metadata: {
			decisionSources: [
				{
					kind: "work",
					id: workId,
					version: index === 99 ? 2 : 1,
					commentCount: index % 4 === 1 ? 1 : 3,
				},
			],
		},
	}));
	const expected = await Promise.all(
		requests.map((request) => decisionSourcesReview(db, orgId, request)),
	);
	statements.length = 0;
	const prefetch = await prefetchDecisionSources(db, orgId, requests);
	expect(
		await Promise.all(
			requests.map((request) =>
				decisionSourcesReview(db, orgId, request, { prefetch }),
			),
		),
	).toEqual(expected);
	expect(statements).toHaveLength(3);
	expect(expected[1]).toEqual({
		current: false,
		reviewable: {
			through: "2026-01-03",
			note: ("Latest facts " + "🔍".repeat(600)).slice(0, 600),
		},
	});
	expect(expected[3]).toEqual({ current: true });
	for (const reviewedThrough of ["2026-01-02", "2026-01-03", "2026-01-07"])
		expect(
			await decisionSourcesReview(db, orgId, requests[1]!, {
				prefetch,
				reviewedThrough,
			}),
		).toEqual(
			await decisionSourcesReview(db, orgId, requests[1]!, {
				reviewedThrough,
			}),
		);
});
