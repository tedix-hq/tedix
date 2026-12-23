import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	listDispatcherHealthReports,
	upsertDispatcherHealthReport,
} from "./dispatcher-health-reports";
import {
	DISPATCHER_HEALTH_SCHEMA,
	getDispatcherHealthSettings,
} from "./dispatcher-health-settings";
import {
	advanceDispatcherHealthPage,
	listDispatcherHealthOrgs,
	readDispatcherActivity,
	readDispatcherHealthPage,
} from "./dispatcher-health";
import { cancelWorkInteraction } from "./interaction-transitions";
import {
	listDispatcherAdmissionReferences,
	listDispatcherWorkReferences,
} from "./dispatcher-work-references";

const T0 = "2026-10-21T20:00:00.000Z";
const T1 = "2026-10-21T21:00:00.000Z";

it("pages active organizations across empty alarm pages, clears old alerts, and fences retries", async () => {
	const { db, engine } = await fixture();
	// Active Work without a tracker produces empty alarm pages. Progress must
	// follow candidates rather than the subset that has alarm facts.
	for (let i = 0; i < 12; i++) {
		const org = `a-${String(i).padStart(2, "0")}`;
		await engine.query(
			"INSERT INTO organizations(id,name,slug) VALUES($1,$2,$3)",
			[org, org, org],
		);
		await engine.query(
			"INSERT INTO work_items(id,org_id,title,disposition,executor_type,executor_id,dispatch_state,admission_spec_revision,created_at) VALUES($1,$2,$3,'accepted','external_agent','codex','ready','revision-1','2026-10-01')",
			[`w-${org}`, org, "Pending"],
		);
	}
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('z-old','Old','z-old');
		INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision)
		VALUES ('gone','z-old','Gone','completed','${T0}','revision-1');
	`);
	await engine.exec(
		"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('old-owner','z-old','owner','owner','owner@example.com','owner','active')",
	);
	await engine.query(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES('old','z-old','gone','coordination','S','P','user','owner','user','owner',$1,$2)",
		[T1, { schema: DISPATCHER_HEALTH_SCHEMA }],
	);
	let time = 1;
	const visited: string[] = [];
	let first = await readDispatcherHealthPage(db, "production", time++);
	expect(first.orgsChecked).toBe(5);
	expect(first.rows).toEqual([]);
	const stale = await readDispatcherHealthPage(db, "production", 99);
	await advanceDispatcherHealthPage(db, first);
	for (let tick = 0; tick < 3; tick++) {
		const page = await readDispatcherHealthPage(db, "production", time++);
		expect(page.orgsChecked).toBeLessThanOrEqual(5);
		visited.push(...page.rows.map((row) => row.orgId));
		await advanceDispatcherHealthPage(db, page);
	}
	expect(visited).toEqual(["busy", "z-old"]);
	await advanceDispatcherHealthPage(db, stale);
	first = await readDispatcherHealthPage(db, "production", time);
	expect(first.rows).toEqual([]);
	expect(first.orgsChecked).toBe(5);
	await advanceDispatcherHealthPage(db, first);
	expect(
		(await readDispatcherHealthPage(db, "production", time)).orgsChecked,
	).toBe(0);
	expect(
		(await readDispatcherHealthPage(db, "staging", time)).orgsChecked,
	).toBe(5);
});

it("persists per-organization alarm cadence without delaying default organizations", async () => {
	const { db, engine } = await fixture();
	await engine.exec(
		`UPDATE organizations SET metadata = '{"dispatcherHealth":{"staleAfterMinutes":90,"alarmIntervalMinutes":10,"reportStaleAfterSeconds":600}}' WHERE id = 'busy'`,
	);
	await engine.exec(`
		INSERT INTO runner_policy_revisions(organization_id,revision,policy,updated_at,updated_by)
		VALUES ('busy',1,'{}','${T1}','owner'),
			('busy',3,'{}','${T1}','owner'),
			('idle',5,'{}','${T1}','owner');
	`);
	expect(
		await getDispatcherHealthSettings(db, "busy", {
			includeRoutingRevision: true,
		}),
	).toMatchObject({
		staleAfterMinutes: 90,
		reportStaleAfterSeconds: 600,
		alarmIntervalMinutes: 10,
		currentRoutingRevision: 3,
	});
	expect(await getDispatcherHealthSettings(db, "idle")).toMatchObject({
		staleAfterMinutes: 45,
		reportStaleAfterSeconds: 300,
		alarmIntervalMinutes: 2,
	});
	const start = Date.parse(T1);
	const first = await readDispatcherHealthPage(db, "test", start);
	expect(first.rows[0]).toMatchObject({ orgId: "busy", staleAfterMinutes: 90 });
	await advanceDispatcherHealthPage(db, first);
	expect(
		(await readDispatcherHealthPage(db, "test", start + 120000)).rows,
	).toEqual([]);
	expect(
		(await readDispatcherHealthPage(db, "test", start + 600000)).rows[0]?.orgId,
	).toBe("busy");
	await engine.exec(
		`UPDATE organizations SET metadata = NULL WHERE id = 'busy'`,
	);
	expect(
		(await readDispatcherHealthPage(db, "test", start + 120000)).rows[0],
	).toMatchObject({
		orgId: "busy",
		staleAfterMinutes: null,
		alarmIntervalMinutes: 2,
	});
});

const seedBase = `
		INSERT INTO organizations(id,name,slug,metadata) VALUES('busy','Busy','busy','{"dispatcherHealth":{"staleAfterMinutes":10}}');
		INSERT INTO organizations(id,name,slug) VALUES('idle','Idle','idle');
		INSERT INTO policy_packs(id,organization_id,name,slug,status,version,definition,published_at) VALUES('pp-old','busy','P','p','active',1,'{}','2026-01-01T00:00:00.000Z');
		INSERT INTO policy_packs(id,organization_id,name,slug,status,version,definition,published_at) VALUES('pp','busy','P','p','active',2,'{"kernelRequestCoordinator":{"enabled":true}}','2026-01-01T00:00:00.000Z');
		INSERT INTO users(id,email) VALUES('owner','owner@example.com');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m1','busy','owner','owner','owner@example.com','owner','active');
	INSERT INTO work_items(id,org_id,title,disposition,executor_type,executor_id,dispatch_state,created_at,admission_spec_revision)
	VALUES
		('ready','busy','Ready','accepted','external_agent','codex','ready','${T0}','revision-1'),
		('ready2','busy','Ready too','accepted','external_agent','codex','ready','${T1}','revision-1'),
		('blocked','busy','Blocked','accepted','external_agent','codex',NULL,'${T0}','revision-1'),
		('noexec','busy','No executor','accepted',NULL,NULL,NULL,'${T0}','revision-1'),
		('proposed','busy','Proposed','proposed','external_agent','codex',NULL,'${T0}','revision-1'),
		('running','busy','Running','accepted','external_agent','codex',NULL,'${T0}','revision-1');
`;

function d1Fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => {
		if (sqlite.isOpen) sqlite.close();
	});
	sqlite.exec(seedBase);
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	sqlite.exec(`
		INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at)
		VALUES ('a1','running','busy','tedi','x','running',1,'${T1}','${T1}');
	`);
	return sqlite;
}

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(seedBase);
	await engine.exec(`
		INSERT INTO tedis(id,organization_id,name,slug) VALUES ('x','busy','Worker','worker');
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('admission','busy','running',1,'revision-1','tedi','x','admitted','${T1}','2099-01-01','${T1}');
		INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
		VALUES ('a1','admission','running','busy','tedi','x','running',1,'${T1}','${T1}','2099-01-01');
	`);
	return { db, engine };
}

describe("dispatcher health queries", () => {
	it("resolves settled Attempts by ID within the organization, project and viewer scope", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','busy','P','Project','${T0}');
			INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision,project_id,accountable_owner_type,accountable_owner_id)
			VALUES ('private','busy','Private','accepted','${T0}','revision-1','project','user','owner'),
				('foreign','idle','Foreign','accepted','${T0}','revision-1',NULL,NULL,NULL);
			INSERT INTO tedis(id,organization_id,name,slug) VALUES ('foreign-tedi','idle','Foreign worker','foreign-worker');
			INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ('private-admission','busy','private',1,'revision-1','tedi','x','admitted','${T0}','2099-01-01','${T0}'),
				('foreign-admission','idle','foreign',1,'revision-1','tedi','foreign-tedi','admitted','${T0}','2099-01-01','${T0}');
			INSERT INTO work_attempts
				(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,finished_at,outcome,metadata)
			VALUES ('failed','private-admission','private','busy','tedi','x','failed',1,'${T0}','${T1}','2099-01-01','${T1}','failed','{"machineReporterId":"mac","dispatcherLane":"lane"}'),
				('a2','foreign-admission','foreign','idle','tedi','foreign-tedi','running',1,'${T1}','${T1}','2099-01-01',NULL,NULL,'{}');
		`);
		const lookup = { orgId: "busy", attemptIds: new Set(["failed", "a2"]) };
		expect(await listDispatcherAdmissionReferences(db, lookup)).toEqual([
			{
				attemptId: "failed",
				workItemId: "private",
				runtimeState: "failed",
				outcome: "failed",
				startedAt: T0,
				finishedAt: T1,
				reporterId: "mac",
				lane: "lane",
			},
		]);
		expect(
			await listDispatcherAdmissionReferences(db, {
				...lookup,
				excludeProjectId: "project",
			}),
		).toEqual([]);
		expect(
			await listDispatcherAdmissionReferences(db, {
				...lookup,
				viewerUserId: "other-user",
			}),
		).toEqual([]);
		expect(
			await listDispatcherAdmissionReferences(db, {
				...lookup,
				viewerUserId: "owner",
			}),
		).toMatchObject([{ attemptId: "failed" }]);
	});

	it("D1: looks up dispatcher admissions using the Attempt ID index", async () => {
		const sqlite = d1Fixture();
		const statements: string[] = [];
		const db = createDbQueryClient(
			createD1Facade(sqlite, { onPrepare: (query) => statements.push(query) }),
		);
		await listDispatcherAdmissionReferences(db, {
			orgId: "busy",
			attemptIds: new Set(["a1"]),
		});
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`)
			.all("busy", '["a1"]');
		expect(plan.map((row) => String(row.detail)).join("\n")).toMatch(
			/SEARCH work_attempts USING INDEX \S+ \(id=\?\)/,
		);
	});

	it("round-trips duty status and clears it for a later report without duty", async () => {
		const { db } = await fixture();
		const duty = {
			id: "fixture",
			kind: "service" as const,
			state: "waiting" as const,
			observedAt: T1,
			lastRunAt: T0,
			lastExitAt: T1,
			lastExitCode: 7,
			lastExecutor: "codex",
			restartsLastHour: 2,
			retryAt: T1,
			lastProblem: "Runner exited",
		};
		const report = {
			orgId: "busy",
			reporterId: "fixture",
			executor: "codex",
			lane: "fixture",
			running: false,
			observedAt: T1,
			reportedAt: T1,
			lastAdmissionAt: null,
		};
		await upsertDispatcherHealthReport(db, { ...report, duty });
		expect((await listDispatcherHealthReports(db, "busy"))[0]?.duty).toEqual(
			duty,
		);
		await upsertDispatcherHealthReport(db, { ...report, observedAt: T0 });
		expect((await listDispatcherHealthReports(db, "busy"))[0]?.duty).toEqual(
			duty,
		);
		await upsertDispatcherHealthReport(db, report);
		expect((await listDispatcherHealthReports(db, "busy"))[0]?.duty).toBeNull();
		expect(await listDispatcherHealthReports(db, "idle")).toEqual([]);
	});
	it("keeps one current report per organization, reporter, executor, and lane", async () => {
		const { db, engine } = await fixture();
		await engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES('other','Other','other')",
		);
		const base = {
			orgId: "busy",
			reporterId: "mac-studio",
			executor: "codex",
			lane: "primary",
			running: true,
			observedAt: T0,
			reportedAt: T0,
			lastAdmissionAt: null,
			topReason: null,
			topReasonCount: null,
		};
		await upsertDispatcherHealthReport(db, base);
		await upsertDispatcherHealthReport(db, {
			...base,
			running: false,
			observedAt: T1,
			reportedAt: T1,
			topReason: "session label clash",
			topReasonCount: 4,
		});
		await upsertDispatcherHealthReport(db, {
			...base,
			orgId: "other",
			reporterId: "other-host",
		});

		expect(await listDispatcherHealthReports(db, "busy")).toEqual([
			expect.objectContaining({
				reporterId: "mac-studio",
				running: false,
				observedAt: T1,
				reportedAt: T1,
				topReason: "session label clash",
				topReasonCount: 4,
			}),
		]);
		expect(await listDispatcherHealthReports(db, "other")).toHaveLength(1);
	});

	it("bounds an organization's snapshots by server report time", async () => {
		const { db } = await fixture();
		const base = {
			orgId: "busy",
			reporterId: "fixture",
			executor: "codex",
			lane: "legacy",
			running: true,
			observedAt: T0,
			reportedAt: T0,
		};
		await upsertDispatcherHealthReport(db, base);
		await upsertDispatcherHealthReport(db, {
			...base,
			lane: "primary",
			reportedAt: T1,
		});
		await upsertDispatcherHealthReport(db, {
			...base,
			orgId: "idle",
			reportedAt: T1,
		});

		expect(await listDispatcherHealthReports(db, "busy", T1)).toMatchObject([
			{ lane: "primary", reportedAt: T1, observedAt: T0 },
		]);
		expect(await listDispatcherHealthReports(db, "busy")).toHaveLength(2);
	});

	it("lists only orgs with dispatchable Work and reports exact facts", async () => {
		const { db } = await fixture();
		const rows = await listDispatcherHealthOrgs(db);
		expect(rows).toEqual([
			expect.objectContaining({
				orgId: "busy",
				trackerEnabled: true,
				dispatchableCount: 2,
				workItemId: "ready",
				staleAfterMinutes: 10,
				alarmEnabled: true,
				ownerUserId: "owner",
				lastAdmissionAt: T1,
				lastTrackerActionAt: null,
				openAlertId: null,
			}),
		]);
	});

	it("reports an open alert even after the Work is gone", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`UPDATE work_items SET disposition='completed'`);
		await engine.query(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES('alert','busy','ready','coordination','S','P','user','owner','user','owner',$1,$2)",
			[T1, { schema: DISPATCHER_HEALTH_SCHEMA }],
		);
		expect(await listDispatcherHealthOrgs(db)).toEqual([
			expect.objectContaining({
				orgId: "busy",
				dispatchableCount: 0,
				openAlertId: "alert",
				openAlertCreatorId: "owner",
			}),
		]);
	});

	it("reports when the owner last answered an alert", async () => {
		const { db, engine } = await fixture();
		for (const [id, at] of [
			["answered-old", T0],
			["answered", T1],
			["cleared", T1],
			["open", T1],
		] as const) {
			await engine.query(
				"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES($1,'busy','ready','coordination','S','P','user','owner','user','owner',$2,$3)",
				[id, at, { schema: DISPATCHER_HEALTH_SCHEMA }],
			);
		}
		await engine.exec(`
			INSERT INTO work_interaction_responses
				(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at)
			VALUES
				('old-response','busy','answered-old',2,'old-response','user','owner','Answered','coordination_update',true,'${T0}'),
				('response','busy','answered',2,'response','user','owner','Answered','coordination_update',true,'${T1}'),
				('open-update-1','busy','open',2,'open-update-1','user','owner','Working','coordination_update',false,'${T1}');
			INSERT INTO work_interaction_responses
				(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at)
			VALUES ('open-update-2','busy','open',3,'open-update-2','user','owner','Working','coordination_update',false,'${T1}');
		`);
		await cancelWorkInteraction(db, {
			orgId: "busy",
			interactionId: "cleared",
			actor: { type: "user", id: "owner" },
			expectedVersion: 1,
			now: T1,
		});
		expect(await listDispatcherHealthOrgs(db)).toEqual([
			expect.objectContaining({
				orgId: "busy",
				openAlertId: "open",
				openAlertVersion: 3,
				openAlertCreatorId: "owner",
				answeredAlertAt: T1,
			}),
		]);
	});

	it("skips an org without the request tracker unless it has an open alert", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO organizations(id,name,slug) VALUES('plain','Plain','plain');
			INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m2','plain','owner','owner','owner@example.com','owner','active');
			INSERT INTO work_items(id,org_id,title,disposition,executor_type,executor_id,created_at,admission_spec_revision)
				VALUES('plain-ready','plain','Ready','accepted','external_agent','codex','${T0}','revision-1');
		`);
		expect((await listDispatcherHealthOrgs(db)).map((r) => r.orgId)).toEqual([
			"busy",
		]);
		await engine.query(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES('stuck','plain','plain-ready','coordination','S','P','user','owner','user','owner',$1,$2)",
			[T1, { schema: DISPATCHER_HEALTH_SCHEMA }],
		);
		expect(await listDispatcherHealthOrgs(db)).toEqual([
			expect.objectContaining({ orgId: "busy", trackerEnabled: true }),
			expect.objectContaining({
				orgId: "plain",
				trackerEnabled: false,
				openAlertId: "stuck",
			}),
		]);
	});

	it("D1: reads the newest signals by index seek, never a table scan", async () => {
		const sqlite = d1Fixture();
		sqlite.exec(`
			WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<22000)
			INSERT INTO work_items(id,org_id,title,disposition,executor_type,executor_id,dispatch_state,created_at,admission_spec_revision)
			SELECT 'held-'||i,'busy','Held','accepted','external_agent','codex','held',
				'2026-10-20T00:00:00Z','revision-1' FROM n;
			ANALYZE work_items;
		`);
		const statements: string[] = [];
		const prepare = sqlite.prepare.bind(sqlite);
		sqlite.prepare = ((text: string) => {
			statements.push(text);
			return prepare(text);
		}) as typeof sqlite.prepare;
		const db = createDbQueryClient(createD1Facade(sqlite));
		await listDispatcherHealthOrgs(db);
		await readDispatcherActivity(db);
		const plans = statements
			.filter((text) => text.includes("kernel_requests"))
			.map((text) =>
				(
					prepare(`EXPLAIN QUERY PLAN ${text}`).all(
						...Array.from(text.matchAll(/\?/g), () => null),
					) as { detail: string }[]
				)
					.map((row) => row.detail)
					.join("\n"),
			);
		expect(plans).toHaveLength(2);
		for (const plan of plans) {
			expect(plan).toContain(
				"SEARCH a USING COVERING INDEX idx_work_attempt_org_started (org_id=?)",
			);
			expect(plan).toContain(
				"SEARCH k USING COVERING INDEX kernel_requests_updated_idx (organization_id=?)",
			);
			expect(plan).toContain(
				"SEARCH p USING INDEX idx_policy_packs_org (organization_id=?)",
			);
			expect(plan).not.toMatch(/SCAN (a|k|p|w|h|m)\b/);
		}
		const workSearches = plans[0]?.match(/SEARCH w [^\n]+/g) ?? [];
		expect(workSearches.length).toBeGreaterThanOrEqual(3);
		for (const search of workSearches) {
			expect(search).toContain("idx_work_items_lane_ready");
		}
		const start = statements.length;
		await readDispatcherHealthPage(db, "production", 1);
		const candidate = statements
			.slice(start)
			.find((text) => text.includes("active_alert"))!;
		const candidatePlan = (
			prepare(`EXPLAIN QUERY PLAN ${candidate}`).all(
				...Array.from(candidate.matchAll(/\?/g), () => null),
			) as { detail: string }[]
		)
			.map((row) => row.detail)
			.join("\n");
		expect(candidatePlan).toContain("idx_work_items_lane_ready");
		expect(candidatePlan).not.toMatch(/SCAN (w|x|active_alert)\b/);
		expect(candidate).not.toMatch(/kernel_requests|policy_packs/);
	});

	it("exposes only the two platform timestamps", async () => {
		const { db, engine } = await fixture();
		expect(await readDispatcherActivity(db)).toEqual({
			lastAdmissionAt: T1,
			lastTrackerActionAt: null,
		});
		await engine.exec("UPDATE policy_packs SET definition='{}'");
		expect(await readDispatcherActivity(db)).toEqual({
			lastAdmissionAt: null,
			lastTrackerActionAt: null,
		});
	});
});

it("resolves large reference sets with one tenant-scoped statement on both stores", async () => {
	const sqlite = d1Fixture();
	const statements: string[] = [];
	const d1 = createDbQueryClient(
		createD1Facade(sqlite, { onPrepare: (query) => statements.push(query) }),
	);
	const { db: postgres } = await fixture();
	const ids = new Set([
		"ready",
		"proposed",
		...Array.from({ length: 110 }, (_, i) => `missing-${i}`),
		"ready2",
	]);
	for (const db of [d1, postgres]) {
		expect(await listDispatcherWorkReferences(db, "idle", ids)).toEqual([]);
		const refs = await listDispatcherWorkReferences(db, "busy", ids);
		expect(refs).toHaveLength(2);
		expect(refs).toEqual(
			expect.arrayContaining([
				{
					id: "ready",
					title: "Ready",
					disposition: "accepted",
					priority: "normal",
					completedAt: null,
				},
				expect.objectContaining({ id: "ready2" }),
			]),
		);
		expect(await listDispatcherWorkReferences(db, "busy", new Set())).toEqual(
			[],
		);
	}
	expect(statements).toHaveLength(2);
});
