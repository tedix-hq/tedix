import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import type { DbClient } from "../../client";
import { organizations } from "../../schema-pg/tables/access";
import {
	billingAccounts,
	billingPlanVersions,
	billingProviderUsage,
} from "../../schema-pg/tables/billing";
import {
	tedis,
	runtimeSubmissions,
	tediArtifacts,
} from "../../schema-pg/tables/tedis";
import { insertFixtureProfile } from "../../test/runtime-profile-fixture";
import {
	applyMigrations,
	corePostgresMigrations,
	createMigratedPostgres,
	createTestPostgres,
} from "../../test/test-postgres";
import { getCreditPoolSnapshot } from "./credit-pool";
import {
	getOrgMeterRollup,
	getOrgMeterUsage,
	getToolRunOverage,
	settleOrgBillingMeters,
} from "./meters";

const now = "2026-07-27T12:00:00.000Z";
const periodStart = "2026-07-01T00:00:00.000Z";
const periodEnd = "2026-08-01T00:00:00.000Z";

describe("on migrated Postgres", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await db
			.insert(organizations)
			.values({ id: "org-meter", name: "Meter Org", slug: "meter-org" });
		await db.insert(billingPlanVersions).values({
			id: "plan-meter",
			planKey: "growth",
			version: 9002,
			status: "active",
			name: "Meter Plan",
			includedMonthlyCredits: 10000,
			maxTedis: 5,
			maxCronJobsPerTedi: 10,
			maxIterationsPerTask: 16,
			creditFx: {
				microUsdPerEur: 1000000,
				source: "https://example.test/fx",
				asOf: "2026-07-01",
			},
			metadata: {
				meters: {
					// Plan-set allowance and rate prove charges come from the
					// plan, not the defaults: 2 included, 2 credits each over.
					background_work: { includedPerAgent: 1, creditsPerUnit: 2 },
				},
			},
			effectiveAt: periodStart,
			createdAt: now,
		});
		await db.insert(billingAccounts).values({
			organizationId: "org-meter",
			planVersionId: "plan-meter",
			status: "active",
			billingMode: "stripe",
			periodStart,
			periodEnd,
			createdAt: now,
			updatedAt: now,
		});
		for (const slug of ["agent-one", "agent-two"])
			await db.insert(tedis).values({
				runtimeProfileId: "fixture-runtime",
				id: `tedi-${slug}`,
				organizationId: "org-meter",
				name: slug,
				slug,
			});
	}, 30000);
	afterAll(async () => {
		await close?.();
	});

	it("counts usage per meter and charges the plan's rate past the allowance", async () => {
		const usage = billingProviderUsage;
		const walletRow = (
			group: string,
			identity: "anonymous" | "named",
			runs: number,
			quantity: number,
		) => ({
			id: `${group}:${identity}`,
			organizationId: "org-meter",
			providerUsageId: `wallet:${group}:${identity}`,
			provider: "cloudflare-dynamic-workers",
			model: "dynamic-worker",
			usageKind: "other" as const,
			unit: "units" as const,
			quantity,
			occurredAt: now,
			createdAt: now,
			metadata: { surface: "gateway_model_code", identity, runs },
		});
		// The first flush reports the same 3,000 runs under both identities.
		await db
			.insert(usage)
			.values([
				walletRow("flush-1:g1", "anonymous", 3000, 2500),
				walletRow("flush-1:g1", "named", 3000, 1700),
				walletRow("flush-2:g2", "anonymous", 1500, 500),
			]);

		const submissions = runtimeSubmissions;
		for (const [i, kind] of (
			["skill_workflow", "workflow", "system", "home"] as const
		).entries())
			await db.insert(submissions).values({
				id: `submission-${i}`,
				organizationId: "org-meter",
				subjectKind: "tedi",
				subjectId: "tedi-agent-one",
				sourceKind: kind,
				phase: "admitted",
				createdAt: now,
				updatedAt: now,
			});
		// 3 automatic starts used ("home" does not count); the plan allows 2.

		const artifacts = tediArtifacts;
		await db.insert(artifacts).values({
			id: "artifact-1",
			organizationId: "org-meter",
			tediId: "tedi-agent-one",
			kind: "document",
			name: "report",
			sizeBytes: 8_000_000_000, // 8 GB vs the 7 GB allowance
			createdAt: now,
		});

		// Tool runs: 500 over the 4,000 allowance at 0.1 credit = 50 credits.
		// Background work: 1 over the plan's allowance at its 2-credit rate.
		// Storage: 1 GB over the 7 GB allowance at 50 credits per GB-month.
		const settled = await settleOrgBillingMeters(db, {
			organizationId: "org-meter",
			now,
		});
		expect(settled.chargedCredits).toBe(102);
		const rollup = await getOrgMeterRollup(db, {
			organizationId: "org-meter",
			periodStart,
			periodEnd,
			planMetadata: {
				meters: {
					background_work: { includedPerAgent: 1, creditsPerUnit: 2 },
				},
			},
		});
		expect(rollup.activeAgents).toBe(2);
		expect(
			Object.fromEntries(rollup.meters.map((meter) => [meter.id, meter])),
		).toMatchObject({
			tool_runs: { used: 4500, chargedCredits: 50 },
			background_work: { used: 3, chargedCredits: 2 },
			storage: { used: 8_000_000_000, chargedCredits: 50 },
		});
		const snapshot = await getCreditPoolSnapshot(db, {
			organizationId: "org-meter",
			now,
		});
		expect(snapshot?.usedCredits).toBe(102);
		expect(snapshot?.breakdown.toolRuns).toBe(50);
		expect(snapshot?.breakdown.services).toBe(52);

		// A repeated tick charges nothing more.
		expect(
			(
				await settleOrgBillingMeters(db, {
					organizationId: "org-meter",
					now,
				})
			).chargedCredits,
		).toBe(0);

		// 400 more tool runs grow the cumulative charge: 4,900 - 4,000 = 900
		// over → 90 credits owed, of which 50 already charged.
		await db
			.insert(usage)
			.values(walletRow("flush-3:g3", "anonymous", 400, 400));
		const growth = await settleOrgBillingMeters(db, {
			organizationId: "org-meter",
			now,
		});
		expect(growth.chargedCredits).toBe(40);
		expect(
			await getToolRunOverage(db, {
				organizationId: "org-meter",
				periodStart,
				periodEnd,
			}),
		).toEqual({ runs: 900, creditsPerRun: 0.1 });
	});
});

it("preserves preexisting meter usage and keeps it current after writes", async () => {
	const fixture = await createTestPostgres();
	onTestFinished(fixture.close);
	const { db, engine, url } = fixture;
	const migrations = corePostgresMigrations();
	const upgrade = migrations.findIndex((migration) =>
		migration.sql.some((chunk) =>
			chunk.includes('CREATE TABLE "billing_meter_storage"'),
		),
	);
	expect(upgrade).toBeGreaterThan(0);
	await applyMigrations(url, migrations.slice(0, upgrade));
	await engine.exec(`
		${insertFixtureProfile};
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Org', 'org'), ('other', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug, runtime_profile_id)
		VALUES ('tedi', 'org', 'Tedi', 'tedi', 'fixture-runtime');
		INSERT INTO tedi_artifacts (id, organization_id, tedi_id, kind, name, size_bytes)
		VALUES ('file', 'org', 'tedi', 'document', 'File', 10);
		INSERT INTO kernel_tool_results
			(id, organization_id, conversation_id, source_kind, source_id, object_key, sha256, byte_size, created_at, expires_at, evicted_at)
		VALUES ('live', 'org', 'chat', 'direct_read', 'read-1', 'key-1', 'hash', 20, '${now}', '${periodEnd}', NULL),
			('evicted', 'org', 'chat', 'direct_read', 'read-2', 'key-2', 'hash', 100, '${now}', '${periodEnd}', '${now}');
		INSERT INTO skill_entries (id, organization_id, title, slug, content)
		VALUES ('skill', 'org', 'Skill', 'skill', 'Procedure');
		INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, skill_revision, runtime_environment)
		VALUES ('run', 'org', 'skill', 'tedi', 'instance', 1, 'development');
		INSERT INTO skill_run_artifacts (id, run_id, path, size_bytes) VALUES ('artifact', 'run', 'data', 30);
		INSERT INTO workspace_output_index
			(id, organization_id, workspace_id, output_id, revision, revision_id, is_current, output_kind, title, status,
			 output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id,
			 revision_created_at, updated_at, content_bytes)
		VALUES ('rev-1', 'org', 'workspace', 'doc', 1, 'rev-1', 0, 'document', 'Doc', 'active',
				'user', 'user', '${now}', 'user', 'user', '${now}', '${now}', 40),
			('rev-2', 'org', 'workspace', 'doc', 2, 'rev-2', 1, 'document', 'Doc', 'active',
				'user', 'user', '${now}', 'user', 'user', '${now}', '${now}', 50);
		INSERT INTO runtime_submissions (id, organization_id, subject_kind, subject_id, source_kind, created_at, phase)
		VALUES ('before', 'org', 'tedi', 'tedi', 'workflow', '2026-07-27T09:14:59.999Z', 'admitted'),
			('start', 'org', 'tedi', 'tedi', 'system', '2026-07-27T09:15:00.000Z', 'admitted'),
			('start-hour', 'org', 'tedi', 'tedi', 'skill_workflow', '2026-07-27T09:59:59.999Z', 'admitted'),
			('interior', 'org', 'tedi', 'tedi', 'workflow', '2026-07-27T10:00:00.000Z', 'admitted'),
			('end-hour', 'org', 'tedi', 'tedi', 'system', '2026-07-28 11:15:00', 'admitted'),
			('legacy', 'org', 'tedi', 'tedi', 'workflow', '2026-07-28 23:00:00', 'admitted'),
			('end', 'org', 'tedi', 'tedi', 'system', '2026-07-28T11:16:00.000Z', 'admitted'),
			('manual', 'org', 'tedi', 'tedi', 'home', '${now}', 'admitted');
	`);
	await applyMigrations(url, migrations.slice(upgrade, upgrade + 1));

	const period = {
		organizationId: "org",
		periodStart: "2026-07-27T09:15:00.000Z",
		periodEnd: "2026-07-28T11:16:00.000Z",
	};
	const read = (organizationId = period.organizationId) =>
		getOrgMeterUsage(db, { ...period, organizationId });
	expect(await read()).toMatchObject({
		backgroundWorkStarts: 5,
		storageBytes: 150,
	});
	expect(
		await getOrgMeterUsage(db, {
			...period,
			periodEnd: "2026-07-27T09:59:59.999Z",
		}),
	).toMatchObject({ backgroundWorkStarts: 1 });

	await engine.exec(`
		UPDATE kernel_tool_results SET evicted_at = '${now}' WHERE id = 'live';
		UPDATE skill_run_artifacts SET size_bytes = 35 WHERE id = 'artifact';
		INSERT INTO skill_run_artifacts (id, run_id, path, size_bytes) VALUES ('extra', 'run', 'extra', 5);
		UPDATE skill_runs SET organization_id = 'other' WHERE id = 'run';
		DELETE FROM workspace_output_index WHERE id = 'rev-1';
		UPDATE runtime_submissions SET source_kind = 'home' WHERE id = 'interior';
		UPDATE runtime_submissions SET created_at = '2026-07-28T11:15:59.999Z' WHERE id = 'end';
		DELETE FROM runtime_submissions WHERE id = 'start-hour';
	`);
	expect(await read()).toMatchObject({
		backgroundWorkStarts: 4,
		storageBytes: 60,
	});
	expect(await read("other")).toMatchObject({
		backgroundWorkStarts: 0,
		storageBytes: 40,
	});

	await engine.exec(`
		DELETE FROM skill_runs WHERE id = 'run';
		DELETE FROM organizations WHERE id = 'org';
	`);
	expect(await read("other")).toMatchObject({ storageBytes: 0 });
	expect(await read()).toMatchObject({
		backgroundWorkStarts: 0,
		storageBytes: 0,
	});
}, 30_000);
