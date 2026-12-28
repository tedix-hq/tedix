import { createWorkItem } from "./work-items/work-item-create";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import {
	createMigratedPostgres,
	createPostgresSessionStore,
} from "../test/test-postgres";
import { createCommitResolver } from "./git-commit-aliases";
import {
	findRepositoryPushObservations,
	findWorkImplementationPushes,
	listRepositoryPushObservations,
	stampWorkItemsLandedAt,
} from "./repository-push-observations";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	createRepositoryObservation,
	getRepositoryObservation,
	pendingRepositoryObservations,
	reportRepositoryObservation,
} from "./repository-observations";
import {
	claimRepositoryRepair,
	claimRepositoryRetryDelivery,
	overdueRepositoryObservations,
	finishRepositoryObserverEscalation,
} from "./repository-observer-claims";
import {
	settleAgedRepositoryPushObservations,
	settleRecoveredRepositoryShipObservations,
} from "./repository-observer-settlement";
import {
	gitCommitAliases,
	workAttempts,
	workItemComments,
	workItems,
} from "../schema-pg/tables/work";
async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-example','Example','example'), ('org-other','Other org','other-org'), ('other-org','Other tenant','other-tenant'), ('other','Other','other');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-example','org-example','Observer','observer');
		INSERT INTO tedi_objectives (id, org_id, accountable_owner_type, accountable_owner_id, tedi_id, title, created_at, updated_at)
			VALUES ('objective-example','org-example','tedi','tedi-example','tedi-example','Observe releases','2026-10-17','2026-10-17');
		INSERT INTO projects (id, org_id, key, name, objective_id, created_at) VALUES ('project-example','org-example','EX','Example','objective-example','2026-10-17');
		ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard;
	`);
	return fixture;
}
const event = {
	id: "observation-a",
	orgId: "org-example",
	projectId: "project-example",
	objectiveId: "objective-example",
	ownerTediId: "tedi-example",
	title: "Red Ship abcdef123",
	summary: "Provider failed",
	deadline: "2026-10-17T12:30:00Z",
	now: "2026-10-17T12:00:00Z",
	metadata: {
		repositoryObserver: 1,
		event: {
			kind: "ship_red",
			evidenceUrl: "https://github.com/example/ops/actions/runs/123",
		},
	},
};
const reportInput = (
	id: string,
	report: Parameters<typeof reportRepositoryObservation>[1]["report"],
) => ({
	orgId: event.orgId,
	id,
	workItemId: id,
	authorId: event.ownerTediId,
	body: "Diagnosis",
	report,
	now: event.now,
});

describe("repository observation effects on Postgres", () => {
	it("exposes archived job results through ordinary Work search and read", async () => {
		const { db } = await fixture();
		const receipt = {
			...event,
			title: `CI result post-deploy ${"a".repeat(40)}`,
			summary: "Workspace API: success\nSmoke: skipped",
			deadline: null,
			metadata: { repositoryObserver: 1, event: { kind: "ci_result" } },
		};
		await createRepositoryObservation(db, receipt);
		const matches = await listWorkItemsPage(db, {
			orgId: event.orgId,
			projectId: event.projectId,
			titleContains: receipt.title,
		});
		expect(matches.data.map((row) => row.id)).toEqual([receipt.id]);
		expect(await getWorkItemById(db, receipt.id, event.orgId)).toMatchObject({
			disposition: "cancelled",
			description: receipt.summary,
		});
		expect(
			await pendingRepositoryObservations(db, event.orgId, event.projectId),
		).toEqual([]);
	});
	it("keeps one owned incident per CI signature and records each repeat once", async () => {
		const { db, engine, url } = await fixture();
		const red = (id: string, run: number, key = "job-signature") => ({
			...event,
			id,
			title: "Red CI post-deploy Workspace API",
			metadata: {
				...event.metadata,
				ciIncidentKey: key,
				event: {
					...event.metadata.event,
					kind: "ci_red",
					sha: String(run).repeat(40),
					evidenceUrl: `https://github.com/example/app/actions/runs/${run}`,
				},
			},
		});
		const first = red("run-one", 1);
		const repeat = red("run-two", 2);
		const peer = await createPostgresSessionStore(url);
		const rows = await Promise.all([
			createRepositoryObservation(db, first),
			createRepositoryObservation(peer.db, repeat),
		]).finally(() => peer.close());
		const canonical = rows[0]!;
		expect(rows[1]?.id).toBe(canonical.id);
		expect(canonical.accountableOwnerId).toBe(event.ownerTediId);
		expect((await createRepositoryObservation(db, repeat))?.id).toBe(
			canonical.id,
		);
		expect(
			(await engine.query("SELECT work_item_id FROM work_item_comments")).rows,
		).toEqual([{ work_item_id: canonical.id }]);
		expect(
			(
				await createRepositoryObservation(
					db,
					red("other-job", 2, "different-key"),
				)
			)?.id,
		).toBe("other-job");
		await engine.query(
			"UPDATE work_items SET disposition='completed' WHERE id=$1",
			[canonical.id],
		);
		expect((await createRepositoryObservation(db, repeat))?.id).toBe(
			canonical.id,
		);
		expect(
			(await createRepositoryObservation(db, red("run-three", 3)))?.id,
		).toBe("run-three");
	});

	it("scopes observation reads and preserves the first receipt and diagnosis on redelivery", async () => {
		const { db, engine } = await fixture();
		await createRepositoryObservation(db, event);
		await createRepositoryObservation(db, { ...event, summary: "redelivery" });
		expect(
			await getRepositoryObservation(db, "another-org", event.id),
		).toBeNull();
		expect(
			(await getRepositoryObservation(db, event.orgId, event.id))?.description,
		).toBe("Provider failed");
		const report = reportInput(event.id, {
			diagnosis: "Provider outage",
			stillRed: true,
		});
		await reportRepositoryObservation(db, report);
		await reportRepositoryObservation(db, {
			...report,
			body: "Changed diagnosis",
			report: { diagnosis: "other", stillRed: false },
		});
		expect(
			(await engine.query("SELECT body FROM work_item_comments")).rows,
		).toEqual([{ body: report.body }]);
		expect(
			(await getRepositoryObservation(db, event.orgId, event.id))?.metadata
				?.report,
		).toEqual(report.report);
	});
	it("stamps landedAt once on the Work Items a push carried", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`INSERT INTO work_items (id, org_id, title, disposition, work_kind, created_at, admission_spec_revision)
			VALUES ('work-a','org-example','A','accepted','coding','2026-11-29T00:00:00Z','rev-a'),
				('work-b','org-example','B','accepted','coding','2026-11-29T00:00:00Z','rev-b'),
				('work-other','org-other','C','accepted','coding','2026-11-29T00:00:00Z','rev-c')`);
		for (const landedAt of ["2026-11-30T10:00:00Z", "2026-11-30T11:00:00Z"])
			await stampWorkItemsLandedAt(db, {
				orgId: event.orgId,
				workItemIds: ["work-a", "work-b", "work-missing", "work-other"],
				landedAt,
			});
		expect(
			(await engine.query("SELECT id, landed_at FROM work_items ORDER BY id"))
				.rows,
		).toEqual([
			{ id: "work-a", landed_at: "2026-11-30T10:00:00Z" },
			{ id: "work-b", landed_at: "2026-11-30T10:00:00Z" },
			{ id: "work-other", landed_at: null },
		]);
		expect(
			(
				await engine.query(
					"SELECT work_item_id, occurred_at FROM work_events WHERE event_type = 'work.landed' ORDER BY work_item_id",
				)
			).rows,
		).toEqual([
			{ work_item_id: "work-a", occurred_at: "2026-11-30T10:00:00Z" },
			{ work_item_id: "work-b", occurred_at: "2026-11-30T10:00:00Z" },
		]);
	});
});

it("delivers a diagnosed retry once, and a changed recipe cannot acquire another attempt", async () => {
	const { db } = await fixture();
	await createRepositoryObservation(db, event);
	const claim = (orgId: string, lesson: string, recipe: string) =>
		claimRepositoryRepair(db, orgId, event.id, lesson, recipe, "retry");
	expect(await claim("another-org", "lesson-a", "recipe-a")).toBe(false);
	expect(await claim(event.orgId, "lesson-a", "recipe-a")).toBe(true);
	expect(await claim(event.orgId, "lesson-a", "recipe-a")).toBe(true);
	expect(await claim(event.orgId, "lesson-b", "recipe-b")).toBe(false);
	expect(await claim(event.orgId, "lesson-a", "recipe-b")).toBe(false);
	expect(
		await claimRepositoryRetryDelivery(db, event.orgId, event.id),
	).toBeNull();
	await reportRepositoryObservation(
		db,
		reportInput(event.id, { stillRed: true }),
	);
	expect(
		await claimRepositoryRetryDelivery(db, "another-org", event.id),
	).toBeNull();
	const delivered = await claimRepositoryRetryDelivery(
		db,
		event.orgId,
		event.id,
	);
	expect(delivered).toBe("https://github.com/example/ops/actions/runs/123");
	expect(
		await claimRepositoryRetryDelivery(db, event.orgId, event.id),
	).toBeNull();
});

const pushMetadata = {
	repositoryObserver: 1,
	event: {
		kind: "push",
		repository: "example/repo",
		branch: "main",
		sha: "a".repeat(40),
	},
};
it.each([
	["ship_red", "proposed"],
	["ci_red", "cancelled"],
])(
	"keeps %s open for an unclear report, and leaves it %s after a clear one",
	async (kind, disposition) => {
		const { db } = await fixture();
		await createRepositoryObservation(db, {
			...event,
			metadata: { ...event.metadata, event: { ...event.metadata.event, kind } },
		});
		for (const report of [
			reportInput(event.id, { stillRed: true }),
			reportInput(event.id, {}),
		]) {
			await reportRepositoryObservation(db, report);
			expect(
				(await getRepositoryObservation(db, event.orgId, event.id))
					?.disposition,
			).toBe("proposed");
		}
		await reportRepositoryObservation(
			db,
			reportInput(event.id, { stillRed: false }),
		);
		expect(
			await getRepositoryObservation(db, event.orgId, event.id),
		).toMatchObject({
			disposition,
			metadata: { report: { stillRed: true } },
		});
	},
);
it("reuses Ship surface and step alerts across commits and closes them on recovery", async () => {
	const { db, engine } = await fixture();
	const runUrl = (run: number) =>
		`https://github.com/example/ops/actions/runs/${run}`;
	const red = (run: number) => ({
		...event,
		id: `ship-${run}`,
		now: `2026-10-17T12:0${run}:00.000Z`,
		metadata: {
			repositoryObserver: 1,
			event: {
				kind: "ship_red",
				repository: "example/repo",
				branch: "main",
				surface: "all",
				sha: String(run).repeat(40),
				evidenceUrl: runUrl(run),
				occurredAt: `2026-10-17T12:0${run}:00.000Z`,
			},
		},
	});
	const step = (run: number, failedJob: string) =>
		createWorkItem(db, {
			id: `${failedJob}-${run}`,
			orgId: event.orgId,
			title: `Investigate ship ${failedJob}`,
			workKind: "incident",
			accountableOwnerType: "tedi",
			accountableOwnerId: event.ownerTediId,
			sourceIntentId: `ship:${failedJob}:${run}`,
			createdAt: red(run).now,
			metadata: {
				source: "cloud-ops-ship",
				failedJob,
				productSha: String(run).repeat(40),
				runUrl: runUrl(run),
			},
		});
	for (const run of [1, 2]) {
		for (const name of ["deploy:api", "contracts"])
			expect((await step(run, name)).id).toBe(`${name}-1`);
		expect((await createRepositoryObservation(db, red(run)))?.id).toBe(
			"deploy:api-1",
		);
	}
	await createRepositoryObservation(db, red(2));
	await step(2, "deploy:api");
	expect(
		(
			await engine.query(
				"SELECT count(*)::int AS n FROM work_items WHERE disposition = 'proposed'",
			)
		).rows[0],
	).toEqual({ n: 2 });
	expect(
		(
			await engine.query(
				"SELECT body FROM work_item_comments WHERE work_item_id = 'deploy:api-1'",
			)
		).rows,
	).toEqual([
		{ body: `Ship failed again at ${"2".repeat(40)}.\nRun: ${runUrl(2)}` },
	]);
	const green = {
		orgId: event.orgId,
		projectId: event.projectId,
		repository: "example/repo",
		branch: "main",
		surface: "all",
		shipRepository: "example/ops",
		evidenceUrl: runUrl(3),
		sha: "3".repeat(40),
		liveCommits: ["1".repeat(40), "2".repeat(40)],
		now: "2026-10-17T12:03:00.000Z",
	};
	await settleRecoveredRepositoryShipObservations(db, {
		...green,
		occurredAt: red(1).now,
	});
	expect(
		(
			await engine.query(
				"SELECT count(*)::int AS n FROM work_items WHERE disposition = 'proposed'",
			)
		).rows[0],
	).toEqual({ n: 2 });
	await settleRecoveredRepositoryShipObservations(db, {
		...green,
		green: false,
		recoveredSteps: ["contracts"],
	});
	expect(
		(
			await engine.query(
				"SELECT id FROM work_items WHERE disposition = 'cancelled'",
			)
		).rows,
	).toEqual([{ id: "contracts-1" }]);
	for (const [id, disposition, source] of [
		["legacy-decision", "accepted", "cloud-ops-ship"],
		["after-release-decision", "proposed", "cloud-ops-schema-after-release"],
	] as const)
		await db.insert(workItems).values({
			id,
			orgId: event.orgId,
			projectId: event.projectId,
			title: id,
			workKind: "incident",
			disposition,
			admissionSpecRevision: crypto.randomUUID(),
			metadata: {
				source,
				kind: "postgres-schema-after-release",
				runUrl: runUrl(2),
			},
			createdAt: red(2).now,
		});
	await settleRecoveredRepositoryShipObservations(db, green);
	expect(
		(
			await engine.query(
				"SELECT id, disposition FROM work_items WHERE disposition IN ('proposed', 'accepted') ORDER BY id",
			)
		).rows,
	).toEqual([
		{ id: "after-release-decision", disposition: "proposed" },
		{ id: "legacy-decision", disposition: "accepted" },
	]);
	expect((await step(4, "deploy:api")).id).toBe("deploy:api-4");
});
it("consolidates older Ship alerts within their tenant and failure scope", async () => {
	const { db, engine } = await fixture();
	const shipEvent = {
		kind: "ship_red",
		repository: "example/repo",
		branch: "main",
		surface: "api",
		sha: "a".repeat(40),
		evidenceUrl: "https://github.com/example/ops/actions/runs/1",
	};
	for (const [id, orgId, metadata, createdAt] of [
		[
			"older",
			event.orgId,
			{ repositoryObserver: 1, event: shipEvent },
			"2026-10-17T10:00:00Z",
		],
		[
			"newest",
			event.orgId,
			{ repositoryObserver: 1, event: shipEvent },
			"2026-10-17T11:00:00Z",
		],
		[
			"older-busy",
			event.orgId,
			{ repositoryObserver: 1, event: shipEvent },
			"2026-10-17T10:00:00Z",
		],
		[
			"other-tenant",
			"other",
			{ repositoryObserver: 1, event: shipEvent },
			"2026-10-17T12:00:00Z",
		],
		[
			"other-surface",
			event.orgId,
			{ repositoryObserver: 1, event: { ...shipEvent, surface: "os" } },
			"2026-10-17T12:00:00Z",
		],
		[
			"older-step",
			event.orgId,
			{
				source: "cloud-ops-ship",
				failedJob: "deploy:api",
				runUrl: shipEvent.evidenceUrl,
			},
			"2026-10-17T10:00:00Z",
		],
		[
			"newest-step",
			event.orgId,
			{
				source: "cloud-ops-ship",
				failedJob: "deploy:api",
				runUrl: shipEvent.evidenceUrl,
			},
			"2026-10-17T11:00:00Z",
		],
		[
			"other-repository",
			event.orgId,
			{
				source: "cloud-ops-ship",
				failedJob: "deploy:api",
				runUrl: "https://github.com/example/other/actions/runs/1",
			},
			"2026-10-17T12:00:00Z",
		],
	] as const)
		await db.insert(workItems).values({
			id,
			orgId,
			projectId: event.projectId,
			title: id,
			admissionSpecRevision: crypto.randomUUID(),
			metadata,
			createdAt,
		});
	await db.insert(workAttempts).values({
		id: "busy-attempt",
		orgId: event.orgId,
		workItemId: "older-busy",
		executorType: "tedi",
		executorId: event.ownerTediId,
		attemptNumber: 1,
		startedAt: event.now,
		heartbeatAt: event.now,
		expiresAt: "2026-10-17T13:00:00Z",
	});
	expect(
		(
			await createRepositoryObservation(db, {
				...event,
				id: "incoming",
				metadata: {
					repositoryObserver: 1,
					event: {
						...shipEvent,
						sha: "b".repeat(40),
						evidenceUrl: "https://github.com/example/ops/actions/runs/2",
					},
				},
			})
		)?.id,
	).toBe("newest");
	expect(
		(
			await createWorkItem(db, {
				id: "incoming-step",
				orgId: event.orgId,
				title: "Step failure",
				workKind: "incident",
				accountableOwnerType: "tedi",
				accountableOwnerId: event.ownerTediId,
				createdAt: event.now,
				metadata: {
					source: "cloud-ops-ship",
					failedJob: "deploy:api",
					productSha: "b".repeat(40),
					runUrl: shipEvent.evidenceUrl,
				},
			})
		).id,
	).toBe("newest-step");
	expect(
		(
			await engine.query(
				"SELECT work_item_id AS id FROM work_item_comments ORDER BY work_item_id",
			)
		).rows,
	).toEqual([{ id: "newest" }, { id: "newest-step" }]);
	expect(
		(
			await engine.query(
				"SELECT id FROM work_items WHERE disposition = 'cancelled' ORDER BY id",
			)
		).rows,
	).toEqual([{ id: "older" }, { id: "older-step" }]);
	expect(
		(
			await engine.query(
				"SELECT metadata ->> 'shipSupersededBy' AS id FROM work_items WHERE id = 'older-step'",
			)
		).rows[0],
	).toEqual({ id: "newest-step" });
});
it("closes older red Ship records and shift fixes on the recovered surface", async () => {
	const { db } = await fixture();
	const eventFields = {
		kind: "ship_red",
		repository: "example/repo",
		branch: "main",
		surface: "api",
		sha: "a".repeat(40),
		occurredAt: "2026-10-17T11:00:00Z",
	};
	for (const [id, metadata] of [
		["older-red", { repositoryObserver: 1, event: eventFields }],
		[
			"shift-fix",
			{
				repositoryObserver: 1,
				event: { ...eventFields, sha: "b".repeat(40) },
				engShift: { kind: "ci-fix", surface: "ship" },
			},
		],
		[
			"other-surface",
			{
				repositoryObserver: 1,
				event: { ...eventFields, surface: "os" },
			},
		],
		[
			"later-red",
			{
				repositoryObserver: 1,
				event: { ...eventFields, occurredAt: "2026-10-17T13:00:00Z" },
			},
		],
	] as const)
		await createRepositoryObservation(db, { ...event, id, metadata });
	const green = {
		orgId: event.orgId,
		projectId: event.projectId,
		repository: "example/repo",
		branch: "main",
		surface: "api",
		sha: "b".repeat(40),
		liveCommits: ["a".repeat(40)],
		occurredAt: "2026-10-17T12:00:00Z",
		now: event.now,
	};
	expect(
		await settleRecoveredRepositoryShipObservations(db, {
			...green,
			orgId: "other-org",
		}),
	).toEqual([]);
	expect(await settleRecoveredRepositoryShipObservations(db, green)).toEqual(
		expect.arrayContaining([
			{ id: "older-red", sha: "a".repeat(40) },
			{ id: "shift-fix", sha: "b".repeat(40) },
		]),
	);
	for (const id of ["other-surface", "later-red"])
		expect(
			(await getRepositoryObservation(db, event.orgId, id))?.disposition,
		).toBe("proposed");
	expect(await settleRecoveredRepositoryShipObservations(db, green)).toEqual(
		[],
	);
});
describe("one failed Ship", () => {
	const sha = (letter: string) => letter.repeat(40);
	const runUrl = (run: number) =>
		`https://github.com/example/ops/actions/runs/${run}`;
	const at = (minute: number) =>
		`2026-10-17T12:${String(minute).padStart(2, "0")}:00.000Z`;
	const red = (run: number, commit: string, minute: number) => ({
		...event,
		id: `ship-${commit}`,
		now: at(minute + 1),
		metadata: {
			repositoryObserver: 1,
			event: {
				kind: "ship_red",
				projectId: event.projectId,
				repository: "example/repo",
				branch: "main",
				surface: "all",
				sha: sha(commit),
				evidenceUrl: runUrl(run),
				occurredAt: at(minute),
			},
			lessons: [{ id: "lesson-a" }],
			targetWorkItemId: `ship-${commit}`,
		},
	});
	type Db = Awaited<ReturnType<typeof fixture>>["db"];
	const file = (
		db: Db,
		run: number,
		commit: string,
		minute: number,
		metadata: { failedJob?: string; awaitsDeploy?: string[] } = {},
	) =>
		createWorkItem(db, {
			id: `incident-${run}`,
			orgId: event.orgId,
			title: "Investigate ship failure",
			workKind: "incident",
			accountableOwnerType: "tedi",
			accountableOwnerId: event.ownerTediId,
			sourceIntentId: `ship:${run}`,
			createdAt: at(minute),
			metadata: {
				source: "cloud-ops-ship",
				failedJob: "shared-step",
				productSha: sha(commit),
				runUrl: runUrl(run),
				...metadata,
			},
		});
	const release = (
		db: Db,
		run: number,
		commit: string,
		minute: number,
		rest: Partial<
			Parameters<typeof settleRecoveredRepositoryShipObservations>[1]
		> = {},
	) =>
		settleRecoveredRepositoryShipObservations(db, {
			orgId: event.orgId,
			projectId: event.projectId,
			repository: "example/repo",
			branch: "main",
			surface: "all",
			shipRepository: "example/ops",
			sha: sha(commit),
			evidenceUrl: runUrl(run),
			occurredAt: at(minute),
			now: at(minute + 1),
			...rest,
		});
	const open = async (engine: Awaited<ReturnType<typeof fixture>>["engine"]) =>
		(
			await engine.query(
				"SELECT id FROM work_items WHERE disposition IN ('proposed','accepted') ORDER BY id",
			)
		).rows.map((row) => (row as { id: string }).id);

	it("keeps the diagnosis, its deadline and the single retry on Ship's incident", async () => {
		const { db, engine } = await fixture();
		await file(db, 1, "a", 0);
		const joined = await createRepositoryObservation(db, red(1, "a", 0));
		expect(joined).toMatchObject({
			id: "incident-1",
			version: 1,
			deadline: event.deadline,
			metadata: {
				failedJob: "shared-step",
				lessons: [{ id: "lesson-a" }],
				targetWorkItemId: "incident-1",
			},
		});
		// A redelivered report finds the same record.
		expect((await createRepositoryObservation(db, red(1, "a", 0)))?.id).toBe(
			"incident-1",
		);
		expect(await open(engine)).toEqual(["incident-1"]);
		expect(
			(
				await pendingRepositoryObservations(db, event.orgId, event.projectId)
			).map((row) => row.id),
		).toEqual(["incident-1"]);
		expect(
			(await overdueRepositoryObservations(db, event.deadline)).map((row) => [
				row.id,
				row.projectId,
			]),
		).toEqual([["incident-1", event.projectId]]);
		expect(
			await claimRepositoryRepair(
				db,
				event.orgId,
				"incident-1",
				"lesson-a",
				"recipe-a",
				"retry",
			),
		).toBe(true);
		await reportRepositoryObservation(
			db,
			reportInput("incident-1", { stillRed: true }),
		);
		expect(
			await claimRepositoryRetryDelivery(db, event.orgId, "incident-1"),
		).toBe(runUrl(1));
		expect(
			await claimRepositoryRetryDelivery(db, event.orgId, "incident-1"),
		).toBeNull();
	});

	it("adds the incident to the observer's record when that came first", async () => {
		const { db, engine } = await fixture();
		await createRepositoryObservation(db, red(1, "a", 0));
		expect((await file(db, 1, "a", 2)).id).toBe("ship-a");
		// Another failed job of the same run stays its own failure.
		expect((await file(db, 2, "b", 3, { failedJob: "deploy:api" })).id).toBe(
			"incident-2",
		);
		expect(await open(engine)).toEqual(["incident-2", "ship-a"]);
		expect(await release(db, 3, "b", 5)).toEqual([
			{ id: "incident-2", sha: null },
		]);
		expect(await release(db, 4, "a", 6)).toEqual([
			{ id: "ship-a", sha: sha("a") },
		]);
	});

	it.each([true, false])(
		"closes on a release with every failed commit and reopens for a repeat (incident filed: %s)",
		async (filed) => {
			const { db, engine } = await fixture();
			for (const [run, commit] of [
				[1, "a"],
				[2, "b"],
			] as const) {
				if (filed) await file(db, run, commit, run);
				await createRepositoryObservation(db, red(run, commit, run));
			}
			const [id] = await open(engine);
			expect(await open(engine)).toHaveLength(1);
			// A rollback and a release of only the later failure both leave it open.
			expect(await release(db, 3, "c", 5)).toEqual([]);
			expect(await release(db, 4, "b", 6)).toEqual([]);
			expect(
				await release(db, 5, "d", 7, { liveCommits: [sha("a"), sha("b")] }),
			).toEqual([{ id, sha: sha("a") }]);
			// A late copy of the old report is the failure that release recovered.
			expect(
				(await createRepositoryObservation(db, red(1, "a", 1)))?.disposition,
			).toBe("cancelled");
			expect(await open(engine)).toEqual([]);
			const again = await createRepositoryObservation(db, red(6, "a", 9));
			expect(again?.disposition).toBe("proposed");
			expect(again?.id).not.toBe(id);
			expect(await open(engine)).toEqual([again?.id]);
			expect((await createRepositoryObservation(db, red(6, "a", 9)))?.id).toBe(
				again?.id,
			);
			expect(await release(db, 7, "a", 12)).toHaveLength(1);
			expect(
				(await createRepositoryObservation(db, red(8, "a", 14)))?.disposition,
			).toBe("proposed");
			expect(await open(engine)).toHaveLength(1);
		},
	);

	it("keeps a surface only a config push selected until a run deploys it", async () => {
		const { db, engine } = await fixture();
		await file(db, 1, "a", 0, {
			failedJob: "deploy:cms",
			awaitsDeploy: ["cms"],
		});
		await file(db, 2, "a", 1, { awaitsDeploy: ["docs", "widget"] });
		await createRepositoryObservation(db, red(1, "a", 0));
		expect(
			await release(db, 3, "a", 5, { deployedSurfaces: ["api", "docs"] }),
		).toEqual([]);
		expect(await open(engine)).toEqual(["incident-1", "incident-2"]);
		// A run that failed elsewhere still put these two live.
		expect(
			await release(db, 4, "a", 6, {
				green: false,
				recoveredSteps: [],
				deployedSurfaces: ["cms", "widget"],
			}),
		).toEqual([{ id: "incident-1", sha: sha("a") }]);
		expect(await release(db, 5, "a", 7, { deployedSurfaces: [] })).toEqual([
			{ id: "incident-2", sha: null },
		]);
	});
});

it("ages reported and unreported pushes, excludes red follow-ups and other work, and caps each tick at 100", async () => {
	const { db, engine } = await fixture();
	for (let i = 0; i < 102; i++)
		await createRepositoryObservation(db, {
			...event,
			id: `push-${i}`,
			// Legacy reports predate settlement and must drain too.
			metadata:
				i < 2
					? { ...pushMetadata, report: i === 0 ? { stillRed: true } : {} }
					: pushMetadata,
		});
	await createRepositoryObservation(db, {
		...event,
		id: "blocked",
		metadata: {
			...pushMetadata,
			event: { ...pushMetadata.event, sha: "b".repeat(40) },
		},
	});
	await createRepositoryObservation(db, {
		...event,
		id: "red",
		metadata: {
			...pushMetadata,
			repositoryObserver: true,
			event: { ...pushMetadata.event, kind: "ci_red", sha: "b".repeat(40) },
		},
	});
	await createRepositoryObservation(db, {
		...event,
		id: "foreign-red",
		orgId: "other-org",
		metadata: {
			...pushMetadata,
			event: { ...pushMetadata.event, kind: "ship_red" },
		},
	});
	await createRepositoryObservation(db, {
		...event,
		id: "ordinary",
		metadata: {},
	});
	await createRepositoryObservation(db, {
		...event,
		id: "active",
		metadata: pushMetadata,
	});
	// Reproduce rows created before advisory pushes were settled at insertion.
	await engine.exec(
		"UPDATE work_items SET disposition = 'proposed', cancelled_at = NULL",
	);
	const expiresAt = "2026-10-18T12:05:00.000Z";
	await db.insert(workAttempts).values({
		id: "attempt",
		orgId: event.orgId,
		workItemId: "active",
		executorType: "tedi",
		executorId: event.ownerTediId,
		attemptNumber: 1,
		startedAt: event.now,
		heartbeatAt: event.now,
		expiresAt,
	});
	expect(
		await settleAgedRepositoryPushObservations(db, "2026-10-18T11:59:59Z"),
	).toHaveLength(0);
	const now = "2026-10-18T12:00:01Z";
	const first = await settleAgedRepositoryPushObservations(db, now);
	const second = await settleAgedRepositoryPushObservations(db, now);
	expect(first).toHaveLength(100);
	expect(second).toHaveLength(1);
	expect([...first, ...second].map((row) => row.id).sort()).toEqual(
		Array.from({ length: 101 }, (_, index) => `push-${index + 1}`).sort(),
	);
	expect(await settleAgedRepositoryPushObservations(db, expiresAt)).toEqual([
		{ id: "active" },
	]);
});

it("claims five incidents without overlap and retries failures behind untouched work", async () => {
	const { db } = await fixture();
	for (let n = 0; n < 12; n++)
		await createRepositoryObservation(db, { ...event, id: `incident-${n}` });
	expect(
		await overdueRepositoryObservations(db, "2026-10-17T12:29:59Z"),
	).toEqual([]);
	const now = event.deadline;
	const first = await overdueRepositoryObservations(db, now);
	expect(first).toHaveLength(5);
	await finishRepositoryObserverEscalation(db, first[0]!, now, "delivered");
	await finishRepositoryObserverEscalation(
		db,
		first[1]!,
		now,
		"observer_timeout",
	);
	const second = await overdueRepositoryObservations(db, now);
	expect(second).toHaveLength(5);
	expect(
		second.some((row) => first.some((previous) => previous.id === row.id)),
	).toBe(false);
	const next = await overdueRepositoryObservations(
		db,
		"2026-10-17T12:35:00.000Z",
	);
	expect(next).toHaveLength(5);
	expect(next.some((row) => row.id === first[0]!.id)).toBe(false);
	expect(
		next.filter(
			(row) => !first.concat(second).some((previous) => previous.id === row.id),
		),
	).toHaveLength(2);
	expect(next.map((row) => row.id)).toContain(first[1]!.id);
});

it.each(["completed", "cancelled"])(
	"ages a push after its red follow-up is %s",
	async (disposition) => {
		const { db, engine } = await fixture();
		await createRepositoryObservation(db, { ...event, metadata: pushMetadata });
		await createRepositoryObservation(db, {
			...event,
			id: "red-follow-up",
			metadata: {
				...pushMetadata,
				event: { ...pushMetadata.event, kind: "ci_red" },
			},
		});
		await engine.exec(
			"UPDATE work_items SET disposition = 'proposed', cancelled_at = NULL",
		);
		const now = "2026-10-19T12:00:00Z";
		expect(await settleAgedRepositoryPushObservations(db, now)).toHaveLength(0);
		await engine.query("UPDATE work_items SET disposition = $1 WHERE id = $2", [
			disposition,
			"red-follow-up",
		]);
		expect(await settleAgedRepositoryPushObservations(db, now)).toEqual([
			{ id: event.id },
		]);
		expect(
			(await getRepositoryObservation(db, event.orgId, "red-follow-up"))
				?.disposition,
		).toBe(disposition);
		expect(await settleAgedRepositoryPushObservations(db, now)).toHaveLength(0);
	},
);

it("closes the observation beside a report on another Work item, preserving the target", async () => {
	const { db, engine } = await fixture();
	await createRepositoryObservation(db, {
		...event,
		id: "source-work",
		metadata: {},
	});
	await createRepositoryObservation(db, {
		...event,
		metadata: { ...pushMetadata, targetWorkItemId: "source-work" },
	});
	await engine.query(
		"UPDATE work_items SET disposition = 'proposed', cancelled_at = NULL WHERE id = $1",
		[event.id],
	);
	await reportRepositoryObservation(db, {
		...reportInput(event.id, {}),
		workItemId: "source-work",
	});
	expect(
		(await getRepositoryObservation(db, event.orgId, event.id))?.disposition,
	).toBe("cancelled");
	expect(
		(
			await engine.query("SELECT disposition FROM work_items WHERE id = $1", [
				"source-work",
			])
		).rows[0],
	).toEqual({ disposition: "proposed" });
	expect(
		(await engine.query("SELECT work_item_id FROM work_item_comments")).rows,
	).toEqual([{ work_item_id: "source-work" }]);
});

it("records and deduplicates pushes off the open board while preserving pending reviews", async () => {
	const { db, engine } = await fixture();
	const now = new Date().toISOString();
	const push = { ...event, now, deadline: null, metadata: pushMetadata };
	await createRepositoryObservation(db, push);
	await createRepositoryObservation(db, { ...push, now: event.now });
	await createRepositoryObservation(db, { ...event, id: "red" });
	expect(
		(
			await engine.query(
				"SELECT id FROM work_items WHERE disposition IN ('proposed','accepted')",
			)
		).rows,
	).toEqual([{ id: "red" }]);
	const row = await getRepositoryObservation(db, event.orgId, event.id);
	expect(row?.cancelledAt).toBe(now);
	expect(
		(await pendingRepositoryObservations(db, event.orgId, event.projectId)).map(
			(r) => r.id,
		),
	).toContain(event.id);
	expect(
		await pendingRepositoryObservations(db, "other-org", event.projectId),
	).toEqual([]);
	await reportRepositoryObservation(db, reportInput(event.id, {}));
	expect(
		(await pendingRepositoryObservations(db, event.orgId, event.projectId)).map(
			(r) => r.id,
		),
	).not.toContain(event.id);
});

it.each(["applied", "not_applied"])(
	"opens push Work only for an unapplied lesson: %s",
	async (verdict) => {
		const { db } = await fixture();
		await createRepositoryObservation(db, { ...event, metadata: pushMetadata });
		const report = reportInput(event.id, {
			stillRed: false,
			lessons: [{ lessonId: "lesson-a", verdict }],
		});
		await reportRepositoryObservation(db, report);
		await reportRepositoryObservation(db, report);
		const row = await getRepositoryObservation(db, event.orgId, event.id);
		expect(row?.disposition).toBe(
			verdict === "not_applied" ? "proposed" : "cancelled",
		);
		if (verdict === "not_applied") {
			expect(row?.cancelledAt).toBeNull();
			expect(row?.version).toBe(2);
			expect(
				await settleAgedRepositoryPushObservations(db, "2026-10-20T12:00:00Z"),
			).toEqual([]);
		}
	},
);

it("does not revive manually cancelled pushes or review expired advisory records", async () => {
	const { db, engine } = await fixture();
	await createRepositoryObservation(db, { ...event, metadata: pushMetadata });
	expect(
		await pendingRepositoryObservations(db, event.orgId, event.projectId),
	).toEqual([]);
	await engine.query(
		"UPDATE work_items SET metadata = jsonb_set(metadata, '{settleReason}', to_jsonb('owner cancelled'::text)) WHERE id = $1",
		[event.id],
	);
	await reportRepositoryObservation(
		db,
		reportInput(event.id, {
			lessons: [{ lessonId: "lesson-a", verdict: "not_applied" }],
		}),
	);
	expect(
		(await getRepositoryObservation(db, event.orgId, event.id))?.disposition,
	).toBe("cancelled");
});

it("matches two-hop settlement aliases in both push readers without rewriting stored proof", async () => {
	const { db, engine } = await fixture();
	const oldSha = "a".repeat(40),
		midSha = "e".repeat(40),
		newSha = "b".repeat(40);
	await db.insert(gitCommitAliases).values([
		{ oldSha, newSha: midSha, repository: "example/product" },
		{ oldSha: midSha, newSha, repository: "example/product" },
	]);
	await createRepositoryObservation(db, {
		...event,
		id: "push",
		metadata: {
			repositoryObserver: 1,
			event: {
				kind: "push",
				sha: newSha,
				commitShas: [newSha],
				workItemId: "delivered",
				branch: "main",
			},
		},
	});
	expect(
		await findWorkImplementationPushes(db, {
			orgId: event.orgId,
			workItemId: "delivered",
			commitShas: [oldSha],
			since: event.now,
		}),
	).toMatchObject([{ id: "push" }]);
	expect(
		await findRepositoryPushObservations(db, {
			orgId: event.orgId,
			projectId: event.projectId,
			shas: [oldSha],
			since: event.now,
		}),
	).toMatchObject([{ sha: newSha, commitShas: [newSha] }]);
	// Reverse direction: old observations remain usable after the rewrite.
	await engine.query(
		"UPDATE work_items SET metadata = jsonb_set(jsonb_set(metadata, '{event,sha}', to_jsonb($1::text)), '{event,commitShas}', $2::jsonb) WHERE id = 'push'",
		[oldSha, JSON.stringify([oldSha])],
	);
	expect(
		await findRepositoryPushObservations(db, {
			orgId: event.orgId,
			projectId: event.projectId,
			shas: [newSha],
			since: event.now,
		}),
	).toMatchObject([{ sha: newSha, commitShas: [newSha] }]);
	const page = {
		orgId: event.orgId,
		projectId: event.projectId,
		limit: 1,
		since: event.now,
	};
	const [newest] = await listRepositoryPushObservations(db, page);
	expect(newest).toMatchObject({ sha: newSha, commitShas: [newSha] });
	expect(
		await listRepositoryPushObservations(db, {
			...page,
			before: { createdAt: newest!.createdAt, id: newest!.id },
		}),
	).toEqual([]);
	expect(
		(await getRepositoryObservation(db, event.orgId, "push"))?.metadata?.event,
	).toMatchObject({ sha: oldSha, commitShas: [oldSha] });
});

it("resolves a dropped commit through an alias chain", async () => {
	const { db } = await fixture();
	const old = "a".repeat(40);
	const mid = "b".repeat(40);
	const dropped = "0".repeat(40);
	await db.insert(gitCommitAliases).values([
		{ oldSha: old, newSha: mid, repository: "example/product" },
		{ oldSha: mid, newSha: dropped, repository: "example/product" },
	]);
	expect(await createCommitResolver(db).canonicalCommit(old)).toBe(dropped);
});

it("preserves observer diagnosis, tenant fences and retry claims on migrated Postgres", async () => {
	const fixture = await createMigratedPostgres();
	const { db, engine } = fixture;
	try {
		await engine.query(
			"INSERT INTO organizations(id,name,slug) VALUES ($1,'Example','example'),('other','Other','other')",
			[event.orgId],
		);
		await engine.query(
			"INSERT INTO projects(id,org_id,key,name,created_at) VALUES ($1,$2,'EX','Example',$3)",
			[event.projectId, event.orgId, event.now],
		);
		await createRepositoryObservation(db, { ...event, objectiveId: null });
		expect(
			await pendingRepositoryObservations(db, event.orgId, event.projectId),
		).toHaveLength(1);
		expect(
			await pendingRepositoryObservations(db, "other", event.projectId),
		).toEqual([]);
		expect(
			await overdueRepositoryObservations(db, "2026-10-17T12:30:00Z"),
		).toHaveLength(1);
		const report = reportInput(event.id, {
			stillRed: true,
			diagnosis: "Provider outage",
		});
		await reportRepositoryObservation(db, report);
		expect(await claimRepositoryRepair(db, "other", event.id, "lesson")).toBe(
			false,
		);
		expect(
			await claimRepositoryRepair(
				db,
				event.orgId,
				event.id,
				"lesson",
				"recipe",
				"retry",
			),
		).toBe(true);
		expect(
			await claimRepositoryRepair(db, event.orgId, event.id, "other-lesson"),
		).toBe(false);
		await reportRepositoryObservation(db, {
			...report,
			body: "Second diagnosis",
			report: { stillRed: false },
		});
		const row = await getRepositoryObservation(db, event.orgId, event.id);
		expect(row?.metadata?.report).toEqual(report.report);
		expect(row?.disposition).toBe("proposed");
		expect(await db.select().from(workItemComments)).toMatchObject([
			{ body: report.body },
		]);
		expect(
			await overdueRepositoryObservations(db, "2026-10-17T12:36:00Z"),
		).toEqual([]);
		await createRepositoryObservation(db, {
			...event,
			id: "json-null",
			objectiveId: null,
			metadata: { ...event.metadata, report: null },
		});
		expect(
			(
				await pendingRepositoryObservations(db, event.orgId, event.projectId)
			).map((row) => row.id),
		).toEqual(["json-null"]);
		await createRepositoryObservation(db, {
			...event,
			id: "old-push",
			objectiveId: null,
			metadata: pushMetadata,
		});
		await engine.query(
			"UPDATE work_items SET disposition='proposed' WHERE id='old-push'",
		);
		await createRepositoryObservation(db, {
			...event,
			id: "red-followup",
			objectiveId: null,
			metadata: {
				...pushMetadata,
				event: { ...pushMetadata.event, kind: "ship_red", surface: "api" },
			},
		});
		expect(
			await settleAgedRepositoryPushObservations(db, "2026-10-19T12:00:00Z"),
		).toEqual([]);
		expect(
			await settleRecoveredRepositoryShipObservations(db, {
				orgId: event.orgId,
				projectId: event.projectId,
				repository: pushMetadata.event.repository,
				branch: pushMetadata.event.branch,
				surface: "api",
				sha: pushMetadata.event.sha,
				now: "2026-10-19T12:00:00Z",
			}),
		).toEqual([{ id: "red-followup", sha: pushMetadata.event.sha }]);
		expect(
			await settleAgedRepositoryPushObservations(db, "2026-10-19T12:00:00Z"),
		).toEqual([{ id: "old-push" }]);
	} finally {
		await fixture.close();
	}
}, 30000);
