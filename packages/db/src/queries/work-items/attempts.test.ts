import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { workAttempts } from "../../schema/work-attempts";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	buildWorkAttemptSettlementMetadata,
	workAttemptCallerMetadata,
} from "./attempt-settlement-metadata";
import { listLatestWorkAttemptSummaries } from "@tedix/db/queries/work-items/attempt-reads";
import {
	recordWorkAttemptRepository,
	recordWorkAttemptRepositoryCandidate,
	recordWorkAttemptRepositoryCandidatePublication,
	claimWorkAttemptRepositoryCandidatePublication,
} from "@tedix/db/queries/work-items/attempt-repository";

const NOW = "2026-10-01T00:00:00.000Z";
const IDS = {
	workItemId: "22222222-2222-4222-8222-222222222222",
	admissionId: "33333333-3333-4333-8333-333333333333",
	attemptId: "11111111-1111-4111-8111-111111111111",
};

const LEASE = "2026-10-01T01:00:00.000Z";
const attemptScope = {
	orgId: "org",
	...IDS,
	executor: { type: "tedi" as const, id: "worker" },
};

/** One running Attempt admitted for the fixture Work under the real guards. */
async function fixture({ metadata = {}, expiresAt = LEASE } = {}) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Example','example');
		INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active');
		INSERT INTO work_items (id,org_id,title,disposition,created_at,admission_spec_revision)
		VALUES ('${IDS.workItemId}','org','Fixture','accepted','${NOW}','spec');
		INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('${IDS.admissionId}','org','${IDS.workItemId}',1,'spec','tedi','worker','admitted','${NOW}','${expiresAt}','${NOW}');
	`);
	await db.insert(coreTable(db, workAttempts)).values({
		id: IDS.attemptId,
		admissionId: IDS.admissionId,
		workItemId: IDS.workItemId,
		orgId: "org",
		executorType: "tedi",
		executorId: "worker",
		runtimeState: "running",
		attemptNumber: 1,
		startedAt: NOW,
		heartbeatAt: NOW,
		expiresAt,
		metadata: { caller: "kept", ...metadata },
	});
	return { db, engine };
}

describe("latest Work Attempt summaries", () => {
	it("pairs matching landed commits with a cited verification report", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		// Seed settled history without replaying its admission.
		await engine.exec("SET session_replication_role = replica");
		const evidence = (id: string, orgId: string, uri: string) =>
			`INSERT INTO work_evidence (id,org_id,work_item_id,attempt_id,claim_key,kind,disposition,uri,submitted_by_type,submitted_by_id,submitted_at)
				VALUES ('${id}','${orgId}','${IDS.workItemId}','verified','verification','test_report','pending','${uri}','tedi','worker','${NOW}');`;
		const commit = "a".repeat(40);
		const landedAt = "2026-10-01T02:00:00.000Z";
		const verifiedAt = "2026-10-01T03:00:00.000Z";
		await engine.exec(`
			INSERT INTO work_attempts
				(id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,metadata)
			VALUES
				('other-sha','${IDS.workItemId}','org','tedi','worker','finished','landed_unverified',2,'${NOW}','${NOW}','${NOW}','{"settlement":{"mode":"commit","commitShas":["${"b".repeat(40)}"]}}'),
				('landed','${IDS.workItemId}','org','tedi','worker','finished','landed_unverified',3,'${landedAt}','${landedAt}','${landedAt}','{"dispatchVersion":7,"settlement":{"mode":"commit","commitShas":["${commit}"]},"laneResult":{"unverified":"Measure production scan counts"}}');
		`);
		const latest = async () =>
			(
				await listLatestWorkAttemptSummaries(db, {
					orgId: "org",
					workItemIds: [IDS.workItemId],
					includeDelivery: true,
					includeFirstStart: true,
					includeCommitProof: true,
					includeAttemptNumber: true,
				})
			).get(IDS.workItemId);
		expect(await latest()).toEqual({
			attemptId: "landed",
			attemptNumber: 3,
			runtimeState: "finished",
			outcome: "landed_unverified",
			finishedAt: landedAt,
			workItemVersion: 7,
			firstAttemptStartedAt: NOW,
			commitProof: { shas: [commit], repository: null },
			delivery: {
				landedAt,
				verifiedAt: null,
				remaining: "Measure production scan counts",
			},
		});
		await engine.exec(`
			INSERT INTO work_attempts
				(id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,metadata)
			VALUES ('verified','${IDS.workItemId}','org','tedi','worker','finished','succeeded',4,'${verifiedAt}','${verifiedAt}','${verifiedAt}','{"settlement":{"mode":"existing_commits","commitShas":["${commit}"]},"repositoryLifecycle":{"merge":{"repository":"example/repo"}},"laneResult":{"evidenceRefs":["proof"]}}');
			${evidence("foreign-proof", "other", "proof")}
		`);
		expect((await latest())?.delivery?.verifiedAt).toBeNull();
		await engine.exec(evidence("proof", "org", "https://example.com/proof"));
		expect(await latest()).toMatchObject({
			commitProof: { shas: [commit], repository: "example/repo" },
			delivery: { landedAt, verifiedAt, remaining: null },
		});
	});
});

const repository = {
	version: 1 as const,
	provider: "cloudflare_artifacts" as const,
	status: "ready" as const,
	mode: "create" as const,
	repositoryName: `work-22222222-${IDS.attemptId}`,
	repositoryId: "repo-1",
	remote: "https://example.artifacts.cloudflare.net/git/tedix/repo.git",
	defaultBranch: "main",
	sourceRepositoryName: null,
	sourceRef: null,
	baseRevision: null,
	...IDS,
	workItemVersion: 1,
	admissionSpecRevision: "spec-1",
	observedAt: NOW,
	reason: null,
};

const descriptor = {
	version: 1 as const,
	organizationId: "org",
	...IDS,
	repositoryId: repository.repositoryId,
	repositoryName: repository.repositoryName,
	baseRevision: "a".repeat(40),
	files: [{ path: "README.md", blobRevision: "b".repeat(40), bytes: 1 }],
	selectionDigest: "c".repeat(64),
	roomName: "room",
	docKey: "doc",
	createdAt: NOW,
};

describe("server-reserved repository candidate", () => {
	const params = { ...attemptScope, descriptor };

	it("freezes selection once under executor and repository fences", async () => {
		const { db } = await fixture({
			metadata: { repository },
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		await expect(
			recordWorkAttemptRepositoryCandidate(db, {
				...params,
				descriptor: { ...descriptor, workItemId: "other" },
			}),
		).rejects.toThrow("provenance");
		await expect(
			recordWorkAttemptRepositoryCandidate(db, {
				...params,
				executor: { type: "tedi", id: "stranger" },
			}),
		).rejects.toThrow("stale");
		await expect(
			recordWorkAttemptRepositoryCandidate(db, {
				...params,
				descriptor: { ...descriptor, repositoryId: "other" },
			}),
		).rejects.toThrow("stale");
		const result = await recordWorkAttemptRepositoryCandidate(db, params);
		expect(result.metadata).toMatchObject({
			caller: "kept",
			repository,
			repositoryCandidate: descriptor,
		});
		await expect(
			recordWorkAttemptRepositoryCandidate(db, {
				...params,
				descriptor: { ...descriptor, selectionDigest: "d".repeat(64) },
			}),
		).rejects.toThrow("already initialized");
	});
	it("rejects an elapsed lease even with matching repository provenance", async () => {
		const { db } = await fixture({ metadata: { repository } });
		await expect(
			recordWorkAttemptRepositoryCandidate(db, params),
		).rejects.toThrow("stale");
	});
});

describe("recordWorkAttemptRepository", () => {
	const params = { ...attemptScope, repository, recordedAt: NOW };

	it("merges provenance under the live Attempt fence", async () => {
		const { db } = await fixture();
		const attempt = await recordWorkAttemptRepository(db, params);
		expect(attempt.metadata).toMatchObject({ caller: "kept", repository });
	});

	it("rejects mismatched provenance and elapsed leases", async () => {
		const { db } = await fixture();
		await expect(
			recordWorkAttemptRepository(db, {
				...params,
				repository: { ...repository, attemptId: IDS.workItemId },
			}),
		).rejects.toThrow("does not match");
		await expect(
			recordWorkAttemptRepository(db, {
				...params,
				recordedAt: "2026-10-01T02:00:00.000Z",
			}),
		).rejects.toThrow("no longer authoritative");
	});
});

describe("server-reserved metadata", () => {
	it("accepts canonical lifecycle receipts only for this Attempt's ready repository", () => {
		const repositoryLifecycle = {
			version: 1 as const,
			headRevision: "b".repeat(40),
			review: {
				status: "approved" as const,
				evidenceRef: "https://github.com/tedix-hq/tedix/pull/42",
				reviewedAt: "2026-10-01T01:00:00.000Z",
			},
			merge: {
				status: "merged" as const,
				canonicalLedger: "github_main" as const,
				repository: "tedix-hq/tedix",
				commitSha: "c".repeat(40),
				mergedAt: "2026-10-01T01:05:00.000Z",
			},
			deployment: {
				status: "deployed" as const,
				surface: "api",
				revision: "version-1",
				evidenceRef: "https://api.tedix.tech/health",
				observedAt: "2026-10-01T01:10:00.000Z",
			},
		};
		const params = {
			priorMetadata: { caller: "kept", repository },
			metadata: {
				settlement: { mode: "commit", commitSha: "c".repeat(40) },
				repository: { forged: true },
			},
			repositoryLifecycle,
			attemptId: IDS.attemptId,
			workItemId: IDS.workItemId,
		};
		expect(buildWorkAttemptSettlementMetadata(params)).toMatchObject({
			caller: "kept",
			repository,
			repositoryLifecycle,
			settlement: { commitSha: "c".repeat(40) },
		});
		expect(() =>
			buildWorkAttemptSettlementMetadata({
				...params,
				priorMetadata: {},
			}),
		).toThrow("ready Artifacts repository");
	});

	it("blocks forged candidate and publication receipts at start and settlement", () => {
		const metadata = {
			repositoryCandidate: { forged: true },
			repositoryCandidatePublication: { forged: true },
			note: "kept",
		};
		const priorMetadata = {
			repositoryCandidate: descriptor,
			repositoryCandidatePublication: publicationRecord,
		};
		expect(workAttemptCallerMetadata(metadata)).toEqual({ note: "kept" });
		expect(
			buildWorkAttemptSettlementMetadata({
				...IDS,
				priorMetadata,
				metadata: { ...metadata, repositoryLifecycle: { forged: true } },
			}),
		).toEqual({ ...priorMetadata, note: "kept" });
	});
});

const person = {
	name: "Fixture",
	email: "fixture@example.invalid",
	timestamp: 0,
	timezoneOffset: 0,
};
const publicationRecord = {
	preparation: {
		version: 1 as const,
		descriptor,
		position: { generation: 0, revision: 1 },
		contentDigest: "d".repeat(64),
		repositoryBaseRevision: null,
		targetRef: "refs/heads/main",
		remote: repository.remote,
		recipe: { message: "fixture", author: person, committer: person },
		treeRevision: "e".repeat(40),
		commitRevision: "f".repeat(40),
		objectManifestDigest: "1".repeat(64),
		unchanged: false,
		preparedAt: NOW,
		preparationDigest: "2".repeat(64),
	},
	attemptedAt: null,
};

describe("server-reserved candidate publication CAS", () => {
	const claimParams = {
		...attemptScope,
		at: NOW,
		preparationDigest: publicationRecord.preparation.preparationDigest,
	};
	const prepareParams = { ...attemptScope, at: NOW, record: publicationRecord };

	async function reservePublication() {
		const fixtureDb = await fixture({
			metadata: { repository, repositoryCandidate: descriptor },
		});
		expect(
			await recordWorkAttemptRepositoryCandidatePublication(
				fixtureDb.db,
				prepareParams,
			),
		).not.toBeNull();
		return fixtureDb;
	}

	it("reserves an immutable preparation and allows one attempted marker despite heartbeat version changes", async () => {
		const { db, engine } = await reservePublication();
		expect(
			await recordWorkAttemptRepositoryCandidatePublication(db, prepareParams),
		).toBeNull();
		await engine.exec("UPDATE work_attempts SET version=version+1");
		expect(
			await claimWorkAttemptRepositoryCandidatePublication(db, claimParams),
		).not.toBeNull();
		expect(
			await claimWorkAttemptRepositoryCandidatePublication(db, claimParams),
		).toBeNull();
	});
	it.each(["peer", "short lease", "cancelled work", "revoked admission"])(
		"refuses %s before the POST claim",
		async (kind) => {
			const { db, engine } = await reservePublication();
			const params = { ...claimParams };
			if (kind === "peer") params.executor = { type: "tedi", id: "peer" };
			if (kind === "short lease") params.at = "2026-10-01T00:59:00.000Z";
			if (kind === "cancelled work")
				await engine.exec("UPDATE work_items SET disposition='cancelled'");
			if (kind === "revoked admission")
				// Admissions are immutable; simulate a revoked receipt in place.
				await engine.exec(
					"ALTER TABLE work_admissions DISABLE TRIGGER work_admission_immutable_update; UPDATE work_admissions SET decision='rejected', rejection_key='revoked', rejection_code='revoked', rejection_reason='Revoked'",
				);
			expect(
				await claimWorkAttemptRepositoryCandidatePublication(db, params),
			).toBeNull();
		},
	);
});

describe("latest Attempt seek plan", () => {
	it("seeks one latest id per requested Work and fetches only those primary keys in one query", async () => {
		const ids = Array.from({ length: 55 }, (_, i) => `work-${i}`);
		const queries: { sql: string; params: unknown[] }[] = [];
		const { db, engine, close } = await createMigratedPostgres((sql, params) =>
			queries.push({ sql, params }),
		);
		onTestFinished(close);
		await engine.exec("SET session_replication_role = replica");
		await engine.query(
			`INSERT INTO work_attempts
				(id, admission_id, work_item_id, org_id, executor_type, executor_id, runtime_state,
				 attempt_number, started_at, heartbeat_at, finished_at, outcome)
			SELECT id, id, work_id, org_id, 'tedi', 'worker', 'finished',
				i + 1, CASE WHEN i < 98 THEN '2026-11-17' ELSE '2026-11-18' END,
				'2026-11-18', '2026-11-18', 'succeeded'
			FROM unnest($1::text[]) AS work_id
			CROSS JOIN (VALUES ('org'), ('other')) AS organizations(org_id)
			CROSS JOIN generate_series(0, 99) AS i
			CROSS JOIN LATERAL (SELECT org_id || '-' || work_id || '-' || lpad(i::text, 3, '0') AS id) AS attempt`,
			[[...ids, "unrequested"]],
		);
		await engine.exec(
			"SET session_replication_role = origin; ANALYZE work_attempts",
		);
		const result = await listLatestWorkAttemptSummaries(db, {
			orgId: "org",
			workItemIds: [...ids, ids[0]!, "absent"],
		});
		expect(result.size).toBe(ids.length);
		for (const id of ids)
			expect(result.get(id)?.attemptId).toBe(`org-${id}-099`);
		expect(queries).toHaveLength(1);
		const { sql, params } = queries[0]!;
		const { rows } = await engine.query<{ "QUERY PLAN": string }>(
			`EXPLAIN ${sql}`,
			params,
		);
		const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
		expect(plan).toMatch(
			/(?:Index Scan using|Bitmap Index Scan on) work_attempts_pkey\b/,
		);
		expect(plan).toMatch(
			/Index (?:Only )?Scan using idx_work_attempt_org_item_started/,
		);
		expect(plan).not.toMatch(/Seq Scan on work_attempts|\bSort\b/);
	});
});
