import { getColumns } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { billingProviderCostEvidenceVersions as evidence } from "../../schema/billing-provider-costs";
import { tediCallCosts } from "../../schema/tedi-usage";
import { skillRuns } from "../../schema/cognitive";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	billingPlanVersions,
	billingUsagePeriods,
	billingUsageCharges,
	billingUsageQuarantines,
	billingProviderReconciliations,
	externalAgentMcpCredentials,
	externalAgentPrincipals,
	externalAgentSessions,
	tediCallCosts as pgCallCosts,
	workAdmissions,
	workApprovalDecisions,
	workApprovalProposals,
	workAttempts,
	workItems,
	workResourcePools,
	workResourceRequirements,
	workResourceReservations,
} from "../../schema-pg/core";
import { getCallCosts } from "../tedi-usage";
import { getDailySpendRate } from "../tedi-usage-spend";
import { listScheduledWorkflowUsageBySkill } from "../skill-runs/reports";
import { getD1RetentionTableSpec } from "../d1-retention-tables";
import { readD1RetentionPage } from "../d1-retention-rows";
import {
	deleteD1RetentionRows,
	filterD1RetentionReferencedRows,
} from "../d1-retention-guards";
import {
	buildAppendProviderCostEvidenceStatement,
	getProviderCostEvidenceSource,
	executeProviderCostEvidenceBatch,
	getProviderCostEvidenceCurrent,
	providerCostEvidenceIdentityDigest,
	type NewProviderCostEvidenceRow,
} from "./provider-cost-evidence";

function row(
	overrides: Partial<NewProviderCostEvidenceRow> = {},
): NewProviderCostEvidenceRow {
	return {
		id: "00000000-0000-4000-8000-000000000001",
		originalOrgId: "org",
		sourceGatewayId: "gateway",
		gatewayLogId: "log",
		sourceCallId: "call",
		scopeDigest: "a".repeat(64),
		originalSourceDigest: "b".repeat(64),
		occurredAt: "2026-10-07T00:00:00Z",
		recordedAt: "2026-10-07T01:00:00Z",
		provider: "azure-openai",
		nativeModel: "native",
		nativeFactsReceiptDigest: "c".repeat(64),
		basisFactsDigest: "d".repeat(64),
		financialManifestDigest: "e".repeat(64),
		financialWorkId: "financial",
		financialSpecRevision: "spec",
		approvalProposalId: "approval",
		approvalDecisionId: "decision",
		attemptId: "attempt",
		admissionId: "admission",
		createdByActorType: "external_agent",
		createdByActorId: "actor",
		createdBySessionId: "session",
		idempotencyDigest: "f".repeat(64),
		payloadDigest: "1".repeat(64),
		originalTediId: "tedi",
		originalSourceSnapshot: {
			id: "call",
			orgId: "org",
			gatewayId: "gateway",
			gatewayLogId: "log",
			tediId: "tedi",
			snapshotAt: "2026-10-07T00:00:00Z",
			model: "native",
			provider: "azure-openai",
			inputTokens: 100,
			outputTokens: 5,
			totalTokens: 105,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costBasis: "unknown",
			estimatedCostUsd: null,
			dataQuality: "quarantined_no_pricing",
			sessionType: "tedi",
			source: "ai-gateway-log",
			sessionCount: 1,
			success: true,
			cached: false,
		},
		deploymentScope: {},
		financialManifestSnapshot: {},
		approvalDecisionSnapshot: {},
		originalSourceVersion: 1,
		inputTokens: 100,
		outputTokens: 5,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		providerEstimatedCostMicros: 2197,
		financialWorkVersion: 3,
		nativeUsageKnown: true,
		kind: "provider_estimate",
		currency: "USD",
		pricingBasis: "reported_estimate",
		reportedEstimateSnapshot: { original: true },
		reportedCostDecimal: "0.00219662",
		reportedReporter: "cloudflare_ai_gateway",
		...overrides,
	};
}
/** D1 keeps its own copy of the evidence CHECKs and the D1 retention sweep. */
function d1Fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	return { sqlite, db: createDbClient(createD1Facade(sqlite)) };
}

async function postgresFixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi', 'org', 'Example', 'example');
	`);
	return fixture;
}

it("counts retired provider receipts in scheduled workflow spend on Postgres", async () => {
	const { db, engine } = await postgresFixture();
	await engine.exec(
		"INSERT INTO skill_entries (id, organization_id, title, content) VALUES ('skill', 'org', 'Example', 'Example')",
	);
	await db.insert(coreTable(db, skillRuns)).values({
		id: "scheduled-run",
		organizationId: "org",
		skillId: "skill",
		tediId: "tedi",
		workflowInstanceId: "workflow",
		runtimeEnvironment: "production",
		status: "completed",
		createdBy: "schedule",
		startedAt: "2026-10-07 00:00:00",
	});
	const receipt = row();
	await db.insert(coreTable(db, evidence)).values({
		...receipt,
		originalSourceSnapshot: {
			...receipt.originalSourceSnapshot,
			runId: "scheduled-run",
		},
	});
	expect(
		await listScheduledWorkflowUsageBySkill(db, {
			organizationId: "org",
			runtimeEnvironment: "production",
			from: "2026-10-07T00:00:00.000Z",
			to: "2026-10-08T00:00:00.000Z",
			limit: 10,
		}),
	).toEqual([
		{
			skillId: "skill",
			runs: 1,
			pricedRuns: 1,
			unpricedRuns: 0,
			runsWithoutReceipts: 0,
			tokens: 105,
			knownSubtotalUsd: 0.002197,
		},
	]);
});

describe("generated immutable evidence constraints", () => {
	it.each(["d1", "postgres"] as const)(
		"enforces the %s CHECKs for exclusive report/rate facts, known usage and safe inclusive counters",
		async (store) => {
			const { db } = store === "d1" ? d1Fixture() : await postgresFixture();
			await db.insert(coreTable(db, evidence)).values(row());
			for (const override of [
				{ id: "missing", reportedReporter: null },
				{ id: "mixed", inputPriceMicrosPerMillion: 1 },
				{ id: "unknown", nativeUsageKnown: false },
				{ id: "unsafe", cacheWriteTokens: 101 },
				{
					id: "rate",
					pricingBasis: "rate_estimated" as const,
					reportedReporter: null,
					reportedCostDecimal: null,
					reportedEstimateSnapshot: null,
				},
			])
				await expect(
					db.insert(coreTable(db, evidence)).values(
						row({
							...override,
							idempotencyDigest: override.id,
							sourceCallId: override.id,
						}),
					),
				).rejects.toThrow();
		},
	);
	it("rejects second roots, branches, cross-identity parents, updates and deletion", async () => {
		const { db, engine } = await postgresFixture();
		const original = row();
		await db.insert(coreTable(db, evidence)).values(original);
		await expect(
			db.insert(coreTable(db, evidence)).values(
				row({
					id: "other",
					idempotencyDigest: "other",
					financialWorkId: "different",
				}),
			),
		).rejects.toThrow();
		const child = row({
			id: "00000000-0000-4000-8000-000000000002",
			idempotencyDigest: "child",
			supersedesEvidenceVersionId: original.id,
		});
		await db.insert(coreTable(db, evidence)).values(child);
		for (const override of [
			{
				id: "branch",
				idempotencyDigest: "branch",
				supersedesEvidenceVersionId: original.id,
			},
			{
				id: "cross",
				idempotencyDigest: "cross",
				sourceCallId: "different",
				supersedesEvidenceVersionId: child.id,
			},
			{
				id: "missing",
				idempotencyDigest: "missing",
				supersedesEvidenceVersionId: "absent",
			},
		])
			await expect(
				db.insert(coreTable(db, evidence)).values(row(override)),
			).rejects.toThrow();
		await expect(
			engine.exec(
				"UPDATE billing_provider_cost_evidence_versions SET provider_estimated_cost_micros=1",
			),
		).rejects.toThrow();
		await expect(
			engine.exec("DELETE FROM billing_provider_cost_evidence_versions"),
		).rejects.toThrow();
		expect((await getProviderCostEvidenceCurrent(db, "org", "call"))?.id).toBe(
			child.id,
		);
		expect(
			await getProviderCostEvidenceCurrent(db, "other", "call"),
		).toBeNull();
	});
	it("keeps a tenant source in primary storage before and after evidence is recorded", async () => {
		const { db } = d1Fixture();
		await db.insert(tediCallCosts).values({
			id: "call",
			orgId: "org",
			gatewayId: "gateway",
			gatewayLogId: "log",
			snapshotAt: "2024-01-01",
			createdAt: "2024-01-01",
			model: "native",
			success: false,
		});
		const spec = getD1RetentionTableSpec("tedi_call_costs")!;
		const page = await readD1RetentionPage(db, spec, null);
		expect(page).toHaveLength(1);
		expect(
			(await filterD1RetentionReferencedRows(db, spec, page, "9999-12-31"))
				.referencedRows,
		).toBe(1);
		await db.insert(evidence).values(row());
		expect(
			(await filterD1RetentionReferencedRows(db, spec, page, "9999-12-31"))
				.referencedRows,
		).toBe(1);
		expect(await deleteD1RetentionRows(db, spec, page, "2025-01-01")).toBe(0);
		expect(
			await getProviderCostEvidenceSource(db, "org", "call"),
		).not.toBeNull();
	});
	it("retains one exact original source snapshot after source retirement", async () => {
		const { db } = await postgresFixture();
		await db.insert(coreTable(db, evidence)).values(row());
		const result = await getCallCosts(db, "tedi");
		expect(result).toHaveLength(1);
		expect(result[0]?.sourceRetired).toBe(true);
		expect(result[0]?.costBasis).toBe("unknown");
		expect(result[0]?.estimatedCostUsd).toBeNull();
		expect(result[0]?.providerCostEvidence?.providerEstimatedCostMicros).toBe(
			2197,
		);

		const spend = await getDailySpendRate(db, null, 365);
		expect(spend.reviewedEstimateRowCount).toBe(1);
		expect(spend.reviewedEstimateTokens).toBe(105);
		expect(spend.reviewedEstimateMicros).toBe(2197);
		expect(spend.sourceRetiredRowCount).toBe(1);
		expect(spend.knownSubtotalUsd).toBeCloseTo(0.002197);
	});
	it("derives a tenant-scoped identity digest and rejects empty parts", async () => {
		const first = await providerCostEvidenceIdentityDigest(
			"org",
			"gateway",
			"log",
			"call",
		);
		expect(first).not.toBe(
			await providerCostEvidenceIdentityDigest(
				"other",
				"gateway",
				"log",
				"call",
			),
		);
		await expect(
			providerCostEvidenceIdentityDigest("", "gateway", "log", "call"),
		).rejects.toThrow();
	});
});

/** Seed the actual schema objects; authority mutations exercise the production INSERT. */
async function authorityFixture() {
	const { db, pg, engine } = await postgresFixture();
	const now = new Date().toISOString();
	const future = new Date(Date.now() + 3600000).toISOString();
	// The production INSERT must fence independently of these tables' own
	// workflow triggers, so seed the resolved authority directly in this fixture.
	const fixtureTables = [
		"work_items",
		"work_approval_proposals",
		"work_approval_decisions",
		"work_admissions",
		"work_attempts",
		"work_resource_pools",
		"work_resource_reservations",
	];
	const authorityTriggers = (enabled: boolean) =>
		engine.exec(
			fixtureTables
				.map(
					(table) =>
						`ALTER TABLE ${table} ${enabled ? "ENABLE" : "DISABLE"} TRIGGER USER;`,
				)
				.join("\n"),
		);
	await authorityTriggers(false);
	await pg.insert(pgCallCosts).values({
		id: "call",
		orgId: "org",
		tediId: "tedi",
		gatewayId: "gateway",
		gatewayLogId: "log",
		snapshotAt: "2026-10-07T00:00:00Z",
		model: "native",
		provider: "azure-openai",
		inputTokens: 100,
		outputTokens: 5,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 105,
		costBasis: "unknown",
		dataQuality: "quarantined_no_pricing",
		success: true,
		cached: false,
		sessionType: "tedi",
		sessionCount: 1,
		source: "ai-gateway-log",
	});
	await pg.insert(workItems).values({
		title: "Financial evidence",
		createdAt: now,
		updatedAt: now,
		id: "financial",
		orgId: "org",
		version: 3,
		admissionSpecRevision: "spec",
		disposition: "accepted",
		requiredAuthorities: ["financial:billing"],
	});
	await pg.insert(workApprovalProposals).values({
		requesterType: "human",
		requesterId: "owner",
		rationale: "Fixture",
		createdAt: now,
		resolvedAt: now,
		id: "approval",
		orgId: "org",
		workItemId: "financial",
		workItemVersion: 3,
		authorityKey: "financial:billing",
		action: "billing.recordProviderCostEvidence",
		proposal: { manifest: "canonical" },
		version: 2,
		status: "approved",
		approverType: "tedi",
		approverId: "approver",
		expiresAt: future,
	});
	await pg.insert(workApprovalDecisions).values({
		rationale: "Fixture",
		decidedAt: now,
		id: "decision",
		proposalId: "approval",
		resolvedProposalVersion: 2,
		decision: "approved",
		deciderType: "tedi",
		deciderId: "approver",
	});
	await pg.insert(workAdmissions).values({
		decidedAt: now,
		createdAt: now,
		id: "admission",
		orgId: "org",
		workItemId: "financial",
		workItemVersion: 3,
		admissionSpecRevision: "spec",
		decision: "admitted",
		executorType: "external_agent",
		executorId: "actor",
		executorSessionId: "session",
		externalSessionKey: "session-key",
		expiresAt: future,
	});
	await pg.insert(workAttempts).values({
		attemptNumber: 1,
		startedAt: now,
		heartbeatAt: now,
		id: "attempt",
		orgId: "org",
		workItemId: "financial",
		admissionId: "admission",
		runtimeState: "running",
		outcome: null,
		finishedAt: null,
		executorType: "external_agent",
		executorId: "actor",
		executorSessionId: "session",
		externalSessionKey: "session-key",
		expiresAt: future,
		metadata: {},
	});
	await pg.insert(externalAgentPrincipals).values({
		key: "actor",
		displayName: "Example agent",
		credentialBindingType: "api_key",
		credentialBindingId: "fixture-credential",
		createdByType: "user",
		createdById: "owner",
		id: "actor",
		organizationId: "org",
		status: "active",
	});
	await pg.insert(externalAgentSessions).values({
		harness: "codex",
		harnessVersion: "1",
		modelProvider: "example",
		modelId: "fixture",
		modelVersion: "1",
		identitySource: "explicit",
		startedAt: now,
		lastSeenAt: now,
		id: "session",
		organizationId: "org",
		principalId: "actor",
		status: "active",
		endedAt: null,
		externalSessionKey: "session-key",
	});
	await pg.insert(externalAgentMcpCredentials).values({
		mcpServerId: "fixture-server",
		mcpServerUrl: "https://example.test/mcp",
		issuedAt: now,
		id: "credential",
		organizationId: "org",
		principalId: "actor",
		sessionId: "session",
		clientRecordId: "client",
		status: "active",
		revokedAt: null,
		expiresAt: future,
	});
	await pg.insert(workResourcePools).values({
		id: "pool",
		orgId: "org",
		resourceKey: "artifact:fiction",
		allocationMode: "exclusive",
		capacity: 1,
		createdAt: now,
		updatedAt: now,
	});
	await pg.insert(workResourceRequirements).values({
		createdAt: now,
		updatedAt: now,
		orgId: "org",
		workItemId: "financial",
		resourceKey: "artifact:fiction",
		quantity: 1,
	});
	await pg.insert(workResourceReservations).values({
		poolId: "pool",
		poolVersion: 1,
		reservedAt: now,
		id: "reserved",
		orgId: "org",
		workItemId: "financial",
		admissionId: "admission",
		resourceKey: "artifact:fiction",
		quantity: 1,
		state: "active",
		expiresAt: future,
	});
	await authorityTriggers(true);
	const source = (await getProviderCostEvidenceSource(db, "org", "call"))!;
	const params = {
		row: row({
			originalSourceSnapshot: source,
			financialManifestSnapshot: { expiresAt: future },
		}),
		source,
		rawProposal: JSON.stringify({ manifest: "canonical" }),
		proposalVersion: 2,
		authorityKey: "financial:billing",
		designatedApproverType: "tedi" as const,
		designatedApproverId: "approver",
		clientRecordId: "client",
		externalSessionKey: "session-key",
		requestDeadlineAt: future,
		executionSnapshot: null,
		reservationSnapshot: null,
		quarantineSnapshot: null,
	};
	const mutateAuthority = async (mutation: string) => {
		await authorityTriggers(false);
		try {
			await engine.exec(mutation);
		} finally {
			await authorityTriggers(true);
		}
	};
	return { db, pg, engine, params, mutateAuthority };
}
describe("atomic source and authority fences", () => {
	it.each([
		"UPDATE work_items SET version=4",
		"UPDATE work_items SET admission_spec_revision='changed'",
		"UPDATE work_items SET disposition='cancelled'",
		"UPDATE work_items SET required_authorities='[]'",
		"UPDATE work_approval_proposals SET proposal='{}'",
		"UPDATE work_approval_proposals SET status='rejected'",
		"UPDATE work_approval_proposals SET expires_at='2000-01-01'",
		"UPDATE work_approval_decisions SET resolved_proposal_version=1",
		"UPDATE work_approval_decisions SET decider_id='foreign'",
		"UPDATE work_attempts SET expires_at='2000-01-01'",
		"UPDATE work_attempts SET executor_session_id='foreign'",
		"UPDATE work_attempts SET runtime_state='expired', finished_at='2026-10-07', outcome='failed'",
		"UPDATE work_admissions SET admission_spec_revision='changed'",
		"UPDATE work_admissions SET expires_at='2000-01-01'",
		"UPDATE external_agent_principals SET status='suspended'",
		"UPDATE external_agent_sessions SET status='ended', ended_at='2026-10-07'",
		"UPDATE external_agent_mcp_credentials SET status='revoked', revoked_at='2026-10-07'",
		"UPDATE external_agent_mcp_credentials SET client_record_id='foreign'",
		"UPDATE work_resource_reservations SET state='released'",
		"UPDATE work_resource_reservations SET quantity=2",
	])("refuses a mutation between pre-read and INSERT: %s", async (mutation) => {
		const { db, params, mutateAuthority } = await authorityFixture();
		await mutateAuthority(mutation);
		await executeProviderCostEvidenceBatch(db, [
			buildAppendProviderCostEvidenceStatement(db, params),
		]);
		expect(await getProviderCostEvidenceCurrent(db, "org", "call")).toBeNull();
	});
	it.each([
		["late request deadline", { requestDeadlineAt: "2000-01-01T00:00:00Z" }],
		["expired manifest", { expiresAt: "2000-01-01T00:00:00Z" }],
		["nonfinite manifest expiry", { expiresAt: "invalid" }],
		["missing manifest expiry", { expiresAt: null }],
	] as const)("refuses a %s at the SQL boundary", async (_, change) => {
		const { db, params } = await authorityFixture();
		if ("requestDeadlineAt" in change)
			params.requestDeadlineAt = change.requestDeadlineAt;
		else params.row.financialManifestSnapshot = change;
		await executeProviderCostEvidenceBatch(db, [
			buildAppendProviderCostEvidenceStatement(db, params),
		]);
		expect(await getProviderCostEvidenceCurrent(db, "org", "call")).toBeNull();
	});
	it.each(
		Object.keys(getColumns(tediCallCosts)) as Array<
			keyof typeof tediCallCosts.$inferSelect
		>,
	)("fences a change to source %s inside INSERT", async (key) => {
		const column = getColumns(pgCallCosts)[key];
		const { db, engine, params } = await authorityFixture();
		const current = params.source[key];
		const type = column.getSQLType();
		const changed =
			key === "orgId"
				? "other"
				: key === "tediId"
					? null
					: type === "boolean"
						? !current
						: type === "jsonb"
							? { changed: true }
							: typeof current === "number"
								? current + 1
								: type === "bigint" || type === "double precision"
									? 1
									: `changed-${key}`;
		await engine.exec(
			"INSERT INTO organizations (id, name, slug) VALUES ('other','Other','other')",
		);
		await engine.query(`UPDATE tedi_call_costs SET "${column.name}"=$1`, [
			changed,
		]);
		await executeProviderCostEvidenceBatch(db, [
			buildAppendProviderCostEvidenceStatement(db, params),
		]);
		expect(
			await getProviderCostEvidenceCurrent(db, "org", "call"),
			key,
		).toBeNull();
	});
	it.each(["charge", "reconciliation", "quarantine"])(
		"refuses newly linked financial state without mutating it: %s",
		async (kind) => {
			const { db, pg, engine, params } = await authorityFixture();
			if (kind === "charge") {
				await pg.insert(billingPlanVersions).values({
					id: "plan",
					planKey: "fixture",
					version: 1,
					status: "active",
					name: "Example",
					maxTedis: 1,
					maxCronJobsPerTedi: 1,
					maxIterationsPerTask: 1,
					effectiveAt: "2026-10-01",
				});
				await pg.insert(billingUsagePeriods).values({
					id: "period",
					organizationId: "org",
					planVersionId: "plan",
					periodStart: "2026-10-01",
					periodEnd: "2026-11-01",
				});
				await pg.insert(billingUsageCharges).values({
					id: "charge",
					usagePeriodId: "period",
					provider: "azure-openai",
					model: "native",
					source: "operator",
					occurredAt: "2026-10-07",
					organizationId: "org",
					gatewayLogId: "log",
					metadata: {},
				});
			}
			if (kind === "reconciliation")
				await pg.insert(billingProviderReconciliations).values({
					id: "reconciliation",
					ledgerCostMicros: 1,
					providerCostMicros: 2,
					varianceMicros: 1,
					provider: "azure-openai",
					providerResource: "",
					periodStart: "2020-01-01",
					periodEnd: "2030-01-01",
					status: "approved",
				});
			if (kind === "quarantine")
				await pg.insert(billingUsageQuarantines).values({
					id: "quarantine",
					reason: "missing_reservation",
					sourceSnapshotAt: "2026-10-07",
					gatewayLogId: "log",
					organizationId: "org",
				});
			const linkedState = () =>
				engine.query(`
				SELECT (SELECT jsonb_agg(to_jsonb(c)) FROM billing_usage_charges c) AS charges,
					(SELECT jsonb_agg(to_jsonb(r)) FROM billing_provider_reconciliations r) AS reconciliations,
					(SELECT jsonb_agg(to_jsonb(q)) FROM billing_usage_quarantines q) AS quarantines
			`);
			const before = await linkedState();
			await executeProviderCostEvidenceBatch(db, [
				buildAppendProviderCostEvidenceStatement(db, params),
			]);
			expect(
				await getProviderCostEvidenceCurrent(db, "org", "call"),
			).toBeNull();
			expect(await linkedState()).toEqual(before);
		},
	);
});

describe("owning evidence batch", () => {
	it("constructs without persistence and inserts with current authority in a bounded batch", async () => {
		const { db, params } = await authorityFixture();
		const statement = buildAppendProviderCostEvidenceStatement(db, params);
		expect(await getProviderCostEvidenceCurrent(db, "org", "call")).toBeNull();
		await executeProviderCostEvidenceBatch(db, [statement]);
		expect(
			(await getProviderCostEvidenceCurrent(db, "org", "call"))
				?.providerEstimatedCostMicros,
		).toBe(2197);
		expect(() => executeProviderCostEvidenceBatch(db, [])).toThrow();
		expect(() =>
			executeProviderCostEvidenceBatch(db, Array(21).fill(statement)),
		).toThrow();
	});
});
