import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { WorkEvidenceSchema } from "@tedix/api-contract/schemas/work-evidence";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	recordRepositoryCandidatePublicationObservation,
	getRepositoryCandidatePublicationEffect,
	listWorkItemEvidence,
	submitWorkItemEvidence,
} from "./evidence";
import type {
	RepositoryCandidatePreparation,
	RepositoryCandidatePublicationObservation,
} from "@tedix/api-contract/schemas/repository-candidate";
const id = "11111111-1111-4111-8111-111111111111",
	orgId = "44444444-4444-4444-8444-444444444444",
	attemptId = "22222222-2222-4222-8222-222222222222",
	admissionId = "33333333-3333-4333-8333-333333333333",
	now = "2026-10-01T00:00:00.000Z";
function facts() {
	const person = {
		name: "Fixture",
		email: "fixture@example.invalid",
		timestamp: 0,
		timezoneOffset: 0,
	};
	const preparation: RepositoryCandidatePreparation = {
		version: 1,
		descriptor: {
			version: 1,
			organizationId: orgId,
			workItemId: id,
			attemptId,
			admissionId,
			repositoryId: "repo",
			repositoryName: "fixture",
			baseRevision: "a".repeat(40),
			files: [{ path: "file.ts", blobRevision: "b".repeat(40), bytes: 1 }],
			selectionDigest: "c".repeat(64),
			roomName: "room",
			docKey: "doc",
			createdAt: now,
		},
		position: { generation: 0, revision: 1 },
		contentDigest: "d".repeat(64),
		repositoryBaseRevision: null,
		targetRef: "refs/heads/main",
		remote: "https://artifacts.example/fixture.git",
		recipe: { message: "fixture", author: person, committer: person },
		treeRevision: "e".repeat(40),
		commitRevision: "f".repeat(40),
		objectManifestDigest: "1".repeat(64),
		unchanged: false,
		preparedAt: now,
		preparationDigest: "2".repeat(64),
	};
	const metadata = {
		repositoryCandidatePublication: { preparation, attemptedAt: now },
	};
	const observation: RepositoryCandidatePublicationObservation = {
		effect: "acknowledged",
		headRevision: preparation.commitRevision,
		objectPresent: true,
		superseded: false,
		cleanup: "revoked",
		observedAt: now,
	};
	const observedBy = {
		type: "external_agent" as const,
		id: "reader",
		sessionId: "fresh-session",
		userId: "owner",
	};
	return { preparation, observation, observedBy, metadata };
}

function legacyD1Fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const fact = facts();
	sqlite
		.prepare(
			"INSERT INTO work_attempts(id,work_item_id,org_id,runtime_state,metadata,admission_id,executor_type,executor_id,executor_session_id,attempt_number,started_at,heartbeat_at,expires_at,finished_at,outcome) VALUES (?,?,?,'expired',?,?,'external_agent','writer','writer-session',1,?,?,?,?,'expired')",
		)
		.run(
			attemptId,
			id,
			orgId,
			JSON.stringify(fact.metadata),
			admissionId,
			now,
			now,
			now,
			now,
		);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)), ...fact };
}

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	const fact = facts();
	const startedAt = "2026-09-30T23:59:00.000Z";
	await engine.query(
		"INSERT INTO organizations (id,name,slug) VALUES ($1,'Org','org')",
		[orgId],
	);
	await engine.query(
		"INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at) VALUES ($1,$2,'Fixture','accepted','test',$3)",
		[id, orgId, startedAt],
	);
	await engine.query(
		`INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('writer',$1,'writer','Writer','api_key','fixture-key','system','fixture')`,
		[orgId],
	);
	await engine.query(
		`INSERT INTO external_agent_sessions
			(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
		VALUES ('writer-session',$1,'writer','codex:writer','codex','1','fixture','fixture','1','verified',$2,$2)`,
		[orgId, startedAt],
	);
	await engine.query(
		`INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
		VALUES ($1,$2,$3,1,'test','external_agent','writer','writer-session','codex:writer','admitted',$4,$5,$4)`,
		[admissionId, orgId, id, startedAt, now],
	);
	await engine.query(
		`INSERT INTO work_attempts
			(id,work_item_id,org_id,runtime_state,metadata,admission_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,expires_at,finished_at,outcome)
		VALUES ($1,$2,$3,'expired',$4,$5,'external_agent','writer','writer-session','codex:writer',1,$6,$6,$7,$7,'expired')`,
		[attemptId, id, orgId, fact.metadata, admissionId, startedAt, now],
	);
	return { db, engine, ...fact };
}

describe("server-derived historical publication facts", () => {
	it("appends deduplicated observations after expiry without mutating or attaching an active Attempt", async () => {
		const f = await fixture(),
			first = await recordRepositoryCandidatePublicationObservation(f.db, f),
			second = await recordRepositoryCandidatePublicationObservation(f.db, {
				...f,
				observation: {
					...f.observation,
					observedAt: "2026-10-02T00:00:00.000Z",
				},
			});
		expect(first.id).toBe(second.id);
		expect(first.claimKey).toHaveLength(97);
		expect(WorkEvidenceSchema.parse(JSON.parse(JSON.stringify(first)))).toEqual(
			first,
		);
		expect(first.attemptId).toBeNull();
		expect(first.metadata).toMatchObject({
			originalAttemptId: attemptId,
			observedBy: f.observedBy,
		});
		expect(
			(await f.engine.query("SELECT count(*)::int AS n FROM work_events"))
				.rows[0],
		).toEqual({ n: 1 });
		expect(
			(await f.engine.query("SELECT metadata FROM work_attempts")).rows[0],
		).toEqual({ metadata: f.metadata });
	});
	it.each(["reserved kind", "reserved claim prefix"])(
		"rejects public %s poisoning even with otherwise ordinary actor metadata",
		async (kind) => {
			const f = await fixture();
			await expect(
				submitWorkItemEvidence(f.db, {
					orgId,
					workItemId: id,
					claimKey:
						kind === "reserved claim prefix"
							? `repository_candidate_publication:${attemptId}:forged`
							: "ordinary",
					kind:
						kind === "reserved kind"
							? "repository_candidate_publication"
							: "log",
					uri: "artifacts:fixture",
					submittedBy: { type: "user", id: "owner" },
				}),
			).rejects.toThrow(/server-derived/);
		},
	);
	it("retains ACK priority after more than 100 observed facts", async () => {
		const f = await fixture();
		for (let i = 0; i < 105; i++)
			await recordRepositoryCandidatePublicationObservation(f.db, {
				...f,
				observation: {
					...f.observation,
					effect: "observed",
					headRevision: i.toString(16).padStart(40, "0"),
				},
			});
		await recordRepositoryCandidatePublicationObservation(f.db, f);
		expect(
			await getRepositoryCandidatePublicationEffect(f.db, f.preparation),
		).toBe("acknowledged");
	});
	it("repairs only legacy claim bookkeeping without changing facts, events or deduplication", async () => {
		const f = await fixture();
		for (const effect of ["prepared", "unknown", "acknowledged"] as const)
			await recordRepositoryCandidatePublicationObservation(f.db, {
				...f,
				observation: { ...f.observation, effect },
			});
		const legacy = `repository_candidate_publication:${attemptId}:${f.preparation.preparationDigest}`;
		await f.engine.query("UPDATE work_evidence SET claim_key=$1", [legacy]);
		const before = (
			await f.engine.query("SELECT * FROM work_evidence ORDER BY id")
		).rows;
		const events = (
			await f.engine.query("SELECT * FROM work_events ORDER BY sequence")
		).rows;
		const result = await recordRepositoryCandidatePublicationObservation(
			f.db,
			f,
		);
		expect(result.claimKey).toHaveLength(102);
		expect(
			WorkEvidenceSchema.parse(JSON.parse(JSON.stringify(result))),
		).toEqual(result);
		const after = (
			await f.engine.query("SELECT * FROM work_evidence ORDER BY id")
		).rows;
		expect(after.map(({ claim_key: _key, ...fact }) => fact)).toEqual(
			before.map(({ claim_key: _key, ...fact }) => fact),
		);
		const page = await listWorkItemEvidence(f.db, { orgId, workItemId: id });
		expect(page.data).toHaveLength(3);
		for (const row of page.data)
			expect(WorkEvidenceSchema.parse(JSON.parse(JSON.stringify(row)))).toEqual(
				row,
			);
		expect(
			after.every(
				(row) =>
					typeof row.claim_key === "string" && row.claim_key.length <= 120,
			),
		).toBe(true);
		expect(
			(await f.engine.query("SELECT * FROM work_events ORDER BY sequence"))
				.rows,
		).toEqual(events);
		expect(
			(await f.engine.query("SELECT metadata FROM work_attempts")).rows[0],
		).toEqual({ metadata: f.metadata });
		expect(
			await getRepositoryCandidatePublicationEffect(f.db, f.preparation),
		).toBe("acknowledged");
	});
	it("preserves both facts when legacy and canonical observations already coexist", async () => {
		const f = await fixture();
		const canonical = await recordRepositoryCandidatePublicationObservation(
			f.db,
			f,
		);
		const legacy = await recordRepositoryCandidatePublicationObservation(f.db, {
			...f,
			observedBy: { ...f.observedBy, id: "another-owner" },
		});
		await f.engine.query(
			"UPDATE work_evidence SET claim_key=$1,digest=$2,metadata=$3 WHERE id=$4",
			[
				`repository_candidate_publication:${attemptId}:${f.preparation.preparationDigest}`,
				canonical.digest,
				canonical.metadata,
				legacy.id,
			],
		);
		const events = (
			await f.engine.query("SELECT * FROM work_events ORDER BY sequence")
		).rows;
		await recordRepositoryCandidatePublicationObservation(f.db, f);
		const rows = (
			await f.engine.query("SELECT id,claim_key FROM work_evidence")
		).rows;
		expect(rows.map((row) => row.id).sort()).toEqual(
			[canonical.id, legacy.id].sort(),
		);
		expect(
			rows.every(
				(row) =>
					typeof row.claim_key === "string" && row.claim_key.length <= 120,
			),
		).toBe(true);
		expect(
			(await f.engine.query("SELECT * FROM work_events ORDER BY sequence"))
				.rows,
		).toEqual(events);
	});
	it.each(["org", "work", "producer", "preparation"])(
		"does not repair legacy rows outside the trusted %s identity",
		async (field) => {
			const f = legacyD1Fixture();
			const original = await recordRepositoryCandidatePublicationObservation(
				f.db,
				f,
			);
			f.sqlite
				.prepare("UPDATE work_evidence SET claim_key=? WHERE id=?")
				.run(
					`repository_candidate_publication:${attemptId}:${f.preparation.preparationDigest}`,
					original.id,
				);
			if (field === "org")
				f.sqlite
					.prepare("UPDATE work_evidence SET org_id=? WHERE id=?")
					.run("55555555-5555-4555-8555-555555555555", original.id);
			if (field === "work")
				f.sqlite
					.prepare("UPDATE work_evidence SET work_item_id=? WHERE id=?")
					.run("55555555-5555-4555-8555-555555555555", original.id);
			if (field === "producer")
				f.sqlite
					.prepare(
						"UPDATE work_evidence SET submitted_by_id='untrusted' WHERE id=?",
					)
					.run(original.id);
			if (field === "preparation")
				f.sqlite.prepare("UPDATE work_evidence SET metadata=? WHERE id=?").run(
					JSON.stringify({
						...original.metadata,
						preparationDigest: "9".repeat(64),
					}),
					original.id,
				);
			const before = f.sqlite
				.prepare("SELECT * FROM work_evidence WHERE id=?")
				.get(original.id);
			await recordRepositoryCandidatePublicationObservation(f.db, f);
			expect(
				f.sqlite
					.prepare("SELECT * FROM work_evidence WHERE id=?")
					.get(original.id),
			).toEqual(before);
		},
	);
	it("does not repair or return a legacy row when the recorded preparation changes before UPDATE", async () => {
		const f = legacyD1Fixture();
		const original = await recordRepositoryCandidatePublicationObservation(
			f.db,
			f,
		);
		const key = `repository_candidate_publication:${attemptId}:${f.preparation.preparationDigest}`;
		f.sqlite
			.prepare("UPDATE work_evidence SET claim_key=? WHERE id=?")
			.run(key, original.id);
		// Simulate the recorded preparation changing; the terminal-state guard would refuse it.
		f.sqlite.exec("DROP TRIGGER work_attempt_admission_update_guard");
		const facade = createD1Facade(f.sqlite),
			prepare = facade.prepare.bind(facade);
		let raced = false;
		facade.prepare = (query: string) => {
			if (!raced && query.startsWith('update "work_evidence"')) {
				raced = true;
				f.sqlite.prepare("UPDATE work_attempts SET metadata='{}'").run();
			}
			return prepare(query);
		};
		await expect(
			recordRepositoryCandidatePublicationObservation(
				createDbQueryClient(facade),
				f,
			),
		).rejects.toThrow(/unavailable/);
		expect(raced).toBe(true);
		expect(
			f.sqlite
				.prepare("SELECT claim_key FROM work_evidence WHERE id=?")
				.get(original.id),
		).toEqual({ claim_key: key });
		expect(
			f.sqlite.prepare("SELECT count(*) AS n FROM work_events").get(),
		).toEqual({ n: 1 });
	});
	it("cannot append facts to a different preparation", async () => {
		const f = await fixture();
		await expect(
			recordRepositoryCandidatePublicationObservation(f.db, {
				...f,
				preparation: { ...f.preparation, preparationDigest: "9".repeat(64) },
			}),
		).rejects.toThrow(/unavailable/);
	});
});
