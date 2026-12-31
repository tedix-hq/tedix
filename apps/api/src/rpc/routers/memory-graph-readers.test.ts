import { createRouterClient } from "@orpc/server";
import { memoryGraphContract } from "@tedix/api-contract/contracts/memory-graph";
import { memoryEdges, memoryFacts } from "@tedix/db/schema-pg/tables/memory";
import { expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { memoryGraphContractRouter } from "./memory-graph";
import { getCanonicalGraphFacts } from "./memory-graph/graph-read-state";

const ORG = "00000000-0000-4000-8000-000000000502";
const TEAM_TEDI = "00000000-0000-4000-8000-000000000001";
const ANAS_TEDI = "00000000-0000-4000-8000-000000000002";
const PRIVATE = "zanzibar";
const TEAM_FACT = "00000000-0000-4000-9000-000000000000";
/** Of another person: a chat, a lesson, her own tedi, and an unknown origin. */
const HIDDEN = [1, 2, 3, 4].map(
	(n) => `00000000-0000-4000-9000-00000000000${n}`,
);
const [CHAT, LESSON, OWN_TEDI, UNKNOWN] = HIDDEN as [
	string,
	string,
	string,
	string,
];

/** Calls that answer with stored facts, and how a member would ask. */
const READS: Record<string, unknown[]> = {
	browse: [
		{ view: "observations" },
		{ view: "stale" },
		{ view: "contradictions" },
		{ view: "gaps" },
		...HIDDEN.map((factId) => ({ view: "observations", factId })),
	],
	listObservations: [{}, { tediId: ANAS_TEDI }, { tediId: TEAM_TEDI }],
	ask: [{ question: `What about ${PRIVATE.slice(0, 5)} harvest?` }],
	search: [{ query: "harvest" }, { query: "harvest", tediId: ANAS_TEDI }],
	assemble: [TEAM_TEDI, ANAS_TEDI].map((tediId) => ({
		query: "harvest",
		tediId,
	})),
	audit: ["self", "org", "visible", "all"].flatMap((scope) => [
		{ scope, tediId: TEAM_TEDI },
		{ scope, tediId: ANAS_TEDI },
	]),
	synthesize: [{ domain: "harvest" }],
	healthFindings: [undefined],
	"gaps.list": [{}, { tediId: ANAS_TEDI }],
	listRevisions: HIDDEN.map((factId) => ({ factId, includeContent: true })),
	listRecentRevisions: [{}],
	correct: HIDDEN.map((factId) => ({ factId, content: "Changed" })),
	forget: HIDDEN.map((factId) => ({ factId })),
	promote: HIDDEN.map((factId) => ({ factId, visibility: "org" })),
	review: HIDDEN.map((factId) => ({ factId, reviewStatus: "confirmed" })),
	"gaps.resolve": HIDDEN.map((gapId) => ({
		gapId,
		resolvedByFactId: TEAM_FACT,
	})),
	link: HIDDEN.map((sourceFactId) => ({
		sourceFactId,
		targetFactId: TEAM_FACT,
		relationType: "related_to",
	})),
};

/** These name one fact, which a member who may not read it cannot find. */
const BY_FACT = [
	"listRevisions",
	"correct",
	"forget",
	"promote",
	"review",
	"gaps.resolve",
	"link",
];

/** Calls that answer from the graph; all read facts in one place, tested below. */
const GRAPH_READS = [
	"graph.visualization",
	"graph.similar",
	"graph.path",
	"graph.traverse",
	"graph.edges",
	"graph.causalChain",
	"graph.similarDecisions",
];

/** Calls whose answer holds no stored fact: counts, writes, repairs. */
const NO_FACTS = [
	"consolidateObservations",
	"learn",
	"reflect",
	"listDomains",
	"expertise",
	"importBundle",
	"rollbackRevision",
	"reindex",
	"stats",
	"gaps.detect",
	"gaps.report",
	"health",
	"feedback",
	"graph.health",
	"graph.sync",
	"graph.maintenance",
	"graph.repairRecords",
	"graph.recoverFacts",
	"graph.maintenanceTaskStatus",
	"graph.maintenanceTaskList",
	"graph.maintenanceTaskCancel",
	"optimize.scan",
	"optimize.backlog",
	"optimize.execute",
];

function calls(node: object, path: string[] = []): string[] {
	return Object.entries(node).flatMap(([key, value]) =>
		"~orpc" in value
			? [[...path, key].join(".")]
			: calls(value as object, [...path, key]),
	);
}

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Orchard', 'orchard');
		INSERT INTO tedis (id, organization_id, name, slug, scope, owner_user_id) VALUES
			('${TEAM_TEDI}', '${ORG}', 'Team', 'team', 'organization', NULL),
			('${ANAS_TEDI}', '${ORG}', 'Anas', 'anas', 'personal', 'ana');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id) VALUES
			('anas-ws', '${ORG}', 'Private', 'private', 'ana', 'user', 'ana');
		INSERT INTO memory_domains (id, organization_id, name) VALUES ('harvest', '${ORG}', 'harvest');
	`);
	const old = "2024-01-01T00:00:00.000Z";
	const fact = {
		organizationId: ORG,
		domainId: "harvest",
		factType: "technical",
		confidence: 0.9,
		priority: "core",
		reviewStatus: "confirmed",
		topicKey: "harvest",
		createdAt: old,
		updatedAt: old,
	} as const;
	const secret = (id: string) => ({
		...fact,
		id,
		content: `The harvest shed ${id} is called ${PRIVATE}.`,
		visibility: "private" as const,
	});
	const rows = [
		{
			...secret(CHAT),
			tediId: TEAM_TEDI,
			visibility: "workspace" as const,
			sourceSessionId: "workspace:anas-ws",
		},
		{
			...secret(LESSON),
			metadata: { learningFeed: { ownerUserId: "ana" } },
		},
		{ ...secret(OWN_TEDI), tediId: ANAS_TEDI },
		{ ...secret(UNKNOWN), tediId: TEAM_TEDI },
	];
	await db.insert(memoryFacts).values([
		{
			...fact,
			id: TEAM_FACT,
			content: "The harvest starts in September.",
			memoryScope: "org",
			visibility: "org",
		},
		...rows,
		...rows.map((row) => ({
			...row,
			id: crypto.randomUUID(),
			factType: "gap" as const,
		})),
		...rows.map((row) => ({
			...row,
			id: crypto.randomUUID(),
			lastAccessedAt: new Date().toISOString(),
		})),
	]);
	await db.insert(memoryEdges).values(
		HIDDEN.flatMap((id) => [
			{
				id: `to-${id}`,
				sourceFactId: TEAM_FACT,
				targetFactId: id,
				relationType: "contradicts" as const,
			},
			{
				id: `from-${id}`,
				sourceFactId: id,
				targetFactId: TEAM_FACT,
				relationType: "contradicts" as const,
			},
		]),
	);
	const context = (sub: string) =>
		({
			db,
			organizationId: ORG,
			authType: "user",
			userId: sub,
			user: {
				sub,
				permissions: ["tedis:read", "tedis:update", "memory:read"],
				roles: [],
			},
			headers: new Headers(),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			url: new URL("https://api.tedix.test/rpc/memoryGraph"),
		}) as unknown as BaseContext;
	const call = async (sub: string, path: string, input: unknown) => {
		let target: unknown = createRouterClient(memoryGraphContractRouter, {
			context: context(sub),
		});
		for (const key of path.split("."))
			target = (target as Record<string, unknown>)[key];
		return (target as (input: unknown) => Promise<unknown>)(input);
	};
	return { context, call };
}

it("names how every memory call treats another person's facts", () => {
	expect(
		[...Object.keys(READS), ...GRAPH_READS, ...NO_FACTS].sort(),
		"A new memory call reads facts through factOpenTo and is listed here.",
	).toEqual(calls(memoryGraphContract).sort());
});

it("answers no memory call with another person's private facts", async () => {
	const { context, call } = await fixture();
	const answered: string[] = [];
	for (const [path, inputs] of Object.entries(READS))
		for (const input of inputs) {
			const result = await call("ben", path, input).then(
				(value) => {
					answered.push(path);
					return JSON.stringify(value);
				},
				(error: { code?: string; message: string }) => {
					expect
						.soft(
							error.code,
							`${path} ${JSON.stringify(input)}: ${error.message}`,
						)
						.toMatch(/^(NOT_FOUND|FORBIDDEN)$/);
					return error.message;
				},
			);
			expect
				.soft(result, `${path} ${JSON.stringify(input)}`)
				.not.toContain(PRIVATE);
		}
	// Each read answered; a refusal alone would prove nothing.
	expect([...new Set(answered)]).toEqual(
		Object.keys(READS).filter((path) => !BY_FACT.includes(path)),
	);

	const member = createRouterClient(memoryGraphContractRouter, {
		context: {
			...context("ben"),
			user: { sub: "ben", permissions: ["tedis:read"] },
		} as BaseContext,
	});
	const { revisions } = await member.listRevisions({
		factId: TEAM_FACT,
		includeContent: true,
	});
	expect(revisions).toHaveLength(1);
	expect(revisions[0]).not.toHaveProperty("content");
	expect(revisions[0]).not.toHaveProperty("value");

	const seen = async (sub: string) =>
		(
			await getCanonicalGraphFacts(context(sub), ORG, [TEAM_FACT, ...HIDDEN])
		).map((fact) => fact.id);
	expect(await seen("ben")).toEqual([TEAM_FACT]);
	// The same reads do answer the person they belong to.
	expect((await seen("ana")).sort()).toEqual([TEAM_FACT, CHAT, OWN_TEDI]);
	expect(
		JSON.stringify(await call("ana", "browse", { view: "observations" })),
	).toContain(PRIVATE);
}, 120_000);
