import { expect, it, onTestFinished } from "vite-plus/test";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { listOrgWorkAttempts, listOrgWorkRecovery } from "./projections";
import { gitCommitAliases, workAttempts } from "../../schema-pg/tables/work";

const openedAt = "2026-08-20T10:00:00Z";
const startedAt = "2026-08-20T12:00:00Z";
const recoveryScope = { orgId: "org-a", observedAt: "2026-08-20T14:00:00Z" };

async function fixture(observe?: (query: string) => void) {
	const { db, engine, close } = await createMigratedPostgres(observe);
	onTestFinished(close);
	for (const org of ["org-a", "org-b"]) {
		await engine.query(
			"INSERT INTO organizations (id,name,slug) VALUES ($1,$1,$1)",
			[org],
		);
		await engine.query(
			`INSERT INTO external_agent_principals
				(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ($1,$2,'agent','Agent','api_key','fixture-key','system','fixture')`,
			[`agent-${org}`, org],
		);
		await engine.query(
			`INSERT INTO external_agent_sessions
				(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
			VALUES ($1,$2,$3,'codex:session','codex','1','fixture','fixture','1','verified',$4,$4)`,
			[`session-${org}`, org, `agent-${org}`, openedAt],
		);
	}
	return { db, engine };
}

async function seedItem(
	engine: PostgresTestEngine,
	id: string,
	orgId = "org-a",
) {
	await engine.query(
		`INSERT INTO work_items
			(id,org_id,title,disposition,work_kind,risk_level,priority_level,accountable_owner_type,
			 accountable_owner_id,created_at,admission_spec_revision)
		VALUES ($1,$2,$3,'accepted','coding','medium','high','team','platform',$4,'test-revision')`,
		[id, orgId, `Item ${id}`, openedAt],
	);
}

async function seedAttempt(
	engine: PostgresTestEngine,
	params: {
		id: string;
		itemId: string;
		orgId?: string;
		startedAt?: string;
		state?: "finished" | "running" | "expired" | "failed";
		expiresAt?: string;
		attemptNumber?: number;
		settlement?: Record<string, unknown>;
	},
) {
	const at = params.startedAt ?? startedAt;
	const state = params.state ?? "finished";
	const outcome =
		state === "running" ? null : state === "finished" ? "succeeded" : state;
	const orgId = params.orgId ?? "org-a";
	const agentId = `agent-${orgId}`;
	const sessionId = `session-${orgId}`;
	const admissionId = `admission-${params.id}`;
	const expiresAt = params.expiresAt ?? "2026-08-20T15:00:00Z";
	await engine.query(
		`INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
		VALUES ($1,$2,$3,1,'test-revision','external_agent',$4,$5,'codex:session','admitted',$6,$7,$6)`,
		[admissionId, orgId, params.itemId, agentId, sessionId, at, expiresAt],
	);
	await engine.query(
		`INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,
			 attempt_number,started_at,heartbeat_at,expires_at,finished_at,metadata)
		VALUES ($1,$2,$3,$4,'external_agent',$5,$6,'codex:session',$7,$8,$9,$10,$10,$11,$12,$13)`,
		[
			params.id,
			admissionId,
			params.itemId,
			orgId,
			agentId,
			sessionId,
			state,
			outcome,
			params.attemptNumber ?? 1,
			at,
			expiresAt,
			state === "running" ? null : at,
			{ settlement: params.settlement },
		],
	);
}

it("resolves every settlement commit field on a page in one alias query", async () => {
	let aliasReads = 0;
	const { engine, db } = await fixture((query) => {
		if (query.includes('"git_commit_aliases"')) aliasReads++;
	});
	await seedItem(engine, "item");
	const repository = "example/product";
	const evidenceUri = "artifact://test/proof";
	const oldShas = ["1", "2", "3", "4", "5"].map((digit) => digit.repeat(40));
	const newShas = ["a", "b", "c", "d", "e"].map((digit) => digit.repeat(40));
	await db.insert(gitCommitAliases).values(
		oldShas.map((oldSha, index) => ({
			oldSha,
			newSha: newShas[index]!,
			repository,
		})),
	);
	const settlements = (shas: string[]) => [
		{
			mode: "local_branch",
			branch: "example",
			evidenceId: "00000000-0000-4000-8000-000000000001",
			evidenceUri,
			baseCommit: shas[0],
			commitSha: shas[1],
			commitShas: [shas[4], shas[1]],
		},
		{
			mode: "repository_commit",
			repository,
			evidenceUri,
			runId: 1,
			runAttempt: 1,
			commitSha: shas[2],
			runCommitSha: shas[3],
		},
	];
	for (const [index, settlement] of settlements(oldShas).entries()) {
		await seedAttempt(engine, {
			id: `attempt-${index}`,
			itemId: "item",
			attemptNumber: index + 1,
			settlement,
		});
	}
	const readsBefore = aliasReads;

	const page = await listOrgWorkAttempts(db, { orgId: "org-a" });
	expect(
		page.data.map(({ attempt }) => attempt.metadata.settlement).reverse(),
	).toEqual(settlements(newShas));
	expect(aliasReads - readsBefore).toBe(1);
});

it("pages Tedis attempts with tied timestamps without including people or another organization", async () => {
	const { engine, db } = await fixture();
	await seedItem(engine, "item-a");
	await seedItem(engine, "item-b");
	await seedItem(engine, "item-other", "org-b");
	await seedAttempt(engine, { id: "attempt-b", itemId: "item-b" });
	await seedAttempt(engine, { id: "attempt-a", itemId: "item-a" });
	await seedAttempt(engine, {
		id: "attempt-other",
		itemId: "item-other",
		orgId: "org-b",
		startedAt: "2026-08-20T13:00:00Z",
	});
	await engine.exec(`
		INSERT INTO users (id, email) VALUES ('person', 'person@example.test');
		INSERT INTO organization_members (id, organization_id, user_id, email, role, status)
		VALUES ('member', 'org-a', 'person', 'person@example.test', 'owner', 'active');
		INSERT INTO work_admissions
			(id, org_id, work_item_id, work_item_version, admission_spec_revision, executor_type, executor_id, decision, decided_at, expires_at, created_at)
		VALUES ('admission-human', 'org-a', 'item-a', 1, 'test-revision', 'human', 'person', 'admitted',
			'2026-08-20T13:00:00Z', '2026-08-20T15:00:00Z', '2026-08-20T13:00:00Z');
	`);
	await db.insert(workAttempts).values({
		id: "attempt-human",
		admissionId: "admission-human",
		orgId: "org-a",
		workItemId: "item-a",
		executorType: "human",
		executorId: "person",
		runtimeState: "finished",
		outcome: "succeeded",
		attemptNumber: 2,
		startedAt: "2026-08-20T13:00:00Z",
		heartbeatAt: "2026-08-20T13:00:00Z",
		expiresAt: "2026-08-20T15:00:00Z",
		finishedAt: "2026-08-20T13:00:00Z",
	});

	expect(
		(await listOrgWorkAttempts(db, { orgId: "org-a", limit: 1 })).data,
	).toMatchObject([{ attempt: { id: "attempt-human" } }]);
	const slice = { orgId: "org-a", limit: 1, feedActor: "tedis" } as const;
	const first = await listOrgWorkAttempts(db, slice);
	expect(first).toMatchObject({
		data: [{ attempt: { id: "attempt-b" } }],
		hasMore: true,
	});
	const second = await listOrgWorkAttempts(db, {
		...slice,
		cursor: first.nextCursor!,
	});
	expect(second).toMatchObject({
		data: [{ attempt: { id: "attempt-a" } }],
		nextCursor: null,
	});
});

it("lists as live only running attempts whose lease has not ended", async () => {
	const { engine, db } = await fixture();
	const liveAt = "2026-08-20T14:00:00Z";
	for (const [id, state, expiresAt] of [
		["live", "running", "2026-08-20T14:00:01Z"],
		["silent", "running", liveAt],
		["done", "finished", "2026-08-20T15:00:00Z"],
	] as const) {
		await seedItem(engine, id);
		await seedAttempt(engine, {
			id: `attempt-${id}`,
			itemId: id,
			state,
			expiresAt,
		});
	}

	const page = await listOrgWorkAttempts(db, { orgId: "org-a", liveAt });
	expect(page.data.map((row) => row.workItem.id)).toEqual(["live"]);
});

it("reports expired attempts and elapsed leases but excludes healthy work", async () => {
	const { engine, db } = await fixture();
	for (const id of [
		"expired",
		"lease-elapsed",
		"running",
		"recovered",
		"failed",
	]) {
		await seedItem(engine, id);
	}
	await seedAttempt(engine, {
		id: "expired-1",
		itemId: "expired",
		state: "expired",
	});
	await seedAttempt(engine, {
		id: "lease-elapsed-1",
		itemId: "lease-elapsed",
		state: "running",
		expiresAt: recoveryScope.observedAt,
	});
	await seedAttempt(engine, {
		id: "running-1",
		itemId: "running",
		state: "running",
		expiresAt: "2026-08-20T15:00:00Z",
	});
	await seedAttempt(engine, {
		id: "recovered-1",
		itemId: "recovered",
		state: "failed",
	});
	// The newer attempt number wins even when its start timestamp sorts earlier.
	await seedAttempt(engine, {
		id: "recovered-2",
		itemId: "recovered",
		startedAt: "2026-08-20T11:00:00Z",
		attemptNumber: 2,
	});
	await seedAttempt(engine, {
		id: "failed-1",
		itemId: "failed",
		state: "failed",
	});

	const page = await listOrgWorkRecovery(db, recoveryScope);
	expect(page.data).toMatchObject([
		{ id: "lease-elapsed", signals: ["attempt_lease_elapsed"] },
		{
			id: "failed",
			latestAttemptId: "failed-1",
			signals: ["latest_attempt_failed"],
		},
		{ id: "expired", signals: ["latest_attempt_expired"] },
	]);
	const failed = await listOrgWorkRecovery(db, {
		...recoveryScope,
		signal: "latest_attempt_failed",
	});
	expect(failed.data.map((row) => row.id)).toEqual(["failed"]);
});

it("reports reasoned runner holds but excludes routine waits and stale reasons", async () => {
	const { engine, db } = await fixture();
	for (const id of ["runner-held", "unplanned", "ready"])
		await seedItem(engine, id);
	const plan = (state: string, metadata: object, id: string) =>
		engine.query(
			"UPDATE work_items SET dispatch_state=$1, metadata=$2 WHERE id=$3",
			[state, metadata, id],
		);
	const reason = "Three runs failed.";
	await plan("held", { laneDispatch: { reason } }, "runner-held");
	await plan("held", {}, "unplanned");
	await plan("ready", { laneDispatch: { reason: "stale" } }, "ready");

	const page = await listOrgWorkRecovery(db, recoveryScope);
	expect(page.data).toMatchObject([
		{
			id: "runner-held",
			signals: ["dispatch_held"],
			dispatchHoldReason: reason,
		},
	]);
});
