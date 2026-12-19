import { createPGliteFacade } from "../test/pglite-facade";
import { pgTableDdl } from "../test/pg-schema-ddl";
import {
	organizationResidencyPolicies as pgPolicies,
	residencyProviderVersions as pgProviders,
	residencyExecutionReceipts as pgReceipts,
	auditEvents as pgAudit,
} from "../schema-pg/core";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { it, expect, vi } from "vite-plus/test";
import { createDbSession } from "../client";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import {
	getOrganizationResidencyPolicy,
	setOrganizationResidencyPolicy,
	listResidencyProviders,
	publishResidencyProvider,
	recordResidencyExecution,
} from "./data-residency";

function createResidencyD1(sqlite: DatabaseSync) {
	sqlite.exec(
		"PRAGMA foreign_keys=ON; CREATE TABLE organizations (id TEXT PRIMARY KEY); INSERT INTO organizations VALUES ('org_lark'), ('org_elm'); CREATE TABLE audit_events (id TEXT PRIMARY KEY, organization_id TEXT, actor_id TEXT, actor_type TEXT, action TEXT, resource_type TEXT, resource_id TEXT, metadata TEXT, timestamp INTEGER)",
	);
	sqlite.exec(
		readFileSync(
			new URL(
				"../../drizzle/20261017223106_organization-data-residency/migration.sql",
				import.meta.url,
			),
			"utf8",
		),
	);
	return createDbQueryClient(createD1Facade(sqlite));
}
const member = {
	memberKey: "regional-text",
	modalities: ["text" as const, "image" as const],
	revision: 1,
	jurisdiction: "eu" as const,
	enabled: true,
	credentialRef: "REGIONAL_MODEL_KEY",
	evidenceRef: "https://evidence.example/regional-processing",
	expiresAt: "2027-01-01T00:00:00.000Z",
	execution: {
		provider: "azure-openai" as const,
		requestModel: "text-model",
		providerResource: "lark-eu",
		providerOrigin: "https://lark-eu.openai.azure.com",
		deployment: "text-model",
		apiKind: "azure-responses" as const,
		transportKind: "gateway-https" as const,
		gatewayAccountId: "example-account",
		gatewayId: "example-gateway",
	},
};

const policyUpdate = {
	organizationId: "org_lark",
	mode: "eu" as const,
	expectedRevision: 0,
	actorId: "owner_lark",
	now: "2026-10-18T00:00:00.000Z",
};
const nextPolicy = {
	...policyUpdate,
	mode: "unrestricted" as const,
	expectedRevision: 1,
};
const receipt = {
	executionId: "execution-lark",
	organizationId: policyUpdate.organizationId,
	policyRevision: 1,
	memberKey: member.memberKey,
	poolRevision: member.revision,
	providerOrigin: member.execution.providerOrigin,
	credentialRef: member.credentialRef,
	evidenceRef: member.evidenceRef,
	createdAt: policyUpdate.now,
};

it("shares pending policy reads across D1 sessions and refreshes after a write or expiry", async () => {
	using sqlite = new DatabaseSync(":memory:");
	const db = createResidencyD1(sqlite);
	const readPolicy = () =>
		getOrganizationResidencyPolicy(createDbSession(db.$client).db, "org_lark");
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
	try {
		const prepare = vi.spyOn(sqlite, "prepare");
		await Promise.all([readPolicy(), readPolicy()]);
		expect(prepare).toHaveBeenCalledTimes(1);

		await setOrganizationResidencyPolicy(db, policyUpdate);
		expect(await readPolicy()).toMatchObject({ mode: "eu" });
		sqlite.exec(
			"UPDATE organization_residency_policies SET mode='unrestricted'",
		);
		expect(await readPolicy()).toMatchObject({ mode: "eu" });
		clock.mockReturnValue(Date.now() + 60_000);
		expect(await readPolicy()).toMatchObject({ mode: "unrestricted" });
	} finally {
		clock.mockRestore();
	}
});

it("scopes D1 policy reads and revision-checked writes to the selected organization", async () => {
	using sqlite = new DatabaseSync(":memory:");
	const db = createResidencyD1(sqlite);
	await setOrganizationResidencyPolicy(db, policyUpdate);
	await expect(
		setOrganizationResidencyPolicy(db, policyUpdate),
	).rejects.toThrow("revision conflict");
	await expect(
		setOrganizationResidencyPolicy(db, {
			...nextPolicy,
			organizationId: "org_elm",
		}),
	).rejects.toThrow("revision conflict");
	await setOrganizationResidencyPolicy(db, nextPolicy);

	expect(await getOrganizationResidencyPolicy(db, "org_lark")).toMatchObject({
		mode: "unrestricted",
		revision: 2,
	});
	expect(await getOrganizationResidencyPolicy(db, "org_elm")).toBeNull();
	expect(
		sqlite.prepare("SELECT organization_id FROM audit_events").all(),
	).toEqual([{ organization_id: "org_lark" }, { organization_id: "org_lark" }]);
});

it("rolls back a D1 policy write when its audit write fails", async () => {
	using sqlite = new DatabaseSync(":memory:");
	const db = createResidencyD1(sqlite);
	sqlite.exec(
		"CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
	);
	await expect(
		setOrganizationResidencyPolicy(db, policyUpdate),
	).rejects.toThrow("audit unavailable");
	expect(await getOrganizationResidencyPolicy(db, "org_lark")).toBeNull();
});

it("keeps catalog revisions immutable and returns the latest disabled entry", async () => {
	using sqlite = new DatabaseSync(":memory:");
	const db = createResidencyD1(sqlite);
	const disabled = { ...member, revision: 2, enabled: false };
	await publishResidencyProvider(db, member, "operator", policyUpdate.now);
	await expect(
		publishResidencyProvider(db, member, "operator", policyUpdate.now),
	).rejects.toThrow();
	await publishResidencyProvider(db, disabled, "operator", policyUpdate.now);
	expect(await listResidencyProviders(db)).toEqual([disabled]);
});

it("preserves the original D1 execution evidence across receipt replays", async () => {
	using sqlite = new DatabaseSync(":memory:");
	const db = createResidencyD1(sqlite);
	await recordResidencyExecution(db, receipt);
	await recordResidencyExecution(db, {
		...receipt,
		createdAt: "2026-10-18T00:01:00.000Z",
	});
	await expect(
		recordResidencyExecution(db, { ...receipt, policyRevision: 2 }),
	).rejects.toThrow("receipt conflict");
	expect(
		sqlite
			.prepare(
				"SELECT policy_revision, credential_ref, created_at FROM residency_execution_receipts",
			)
			.all(),
	).toEqual([
		{
			policy_revision: 1,
			credential_ref: receipt.credentialRef,
			created_at: receipt.createdAt,
		},
	]);
});

it("preserves policy isolation, atomic audit, catalog JSON and receipt replay on Postgres", async () => {
	const pg = await createPGliteFacade();
	try {
		const { db, engine } = pg;
		await engine.exec(
			"CREATE TABLE organizations(id TEXT PRIMARY KEY); INSERT INTO organizations VALUES ('org_lark'),('org_elm')",
		);
		for (const table of [pgPolicies, pgProviders, pgReceipts, pgAudit])
			for (const ddl of pgTableDdl(table)) await engine.exec(ddl);
		await setOrganizationResidencyPolicy(db, policyUpdate);
		expect(await getOrganizationResidencyPolicy(db, "org_elm")).toBeNull();
		await expect(
			setOrganizationResidencyPolicy(db, policyUpdate),
		).rejects.toThrow("revision conflict");
		expect(
			(await engine.query("SELECT id FROM audit_events")).rows,
		).toHaveLength(1);
		await engine.exec(`CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;
   CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit();`);
		await expect(
			setOrganizationResidencyPolicy(db, nextPolicy),
		).rejects.toMatchObject({ cause: { message: "audit unavailable" } });
		expect(await getOrganizationResidencyPolicy(db, "org_lark")).toMatchObject({
			mode: "eu",
			revision: 1,
		});

		await publishResidencyProvider(db, member, "operator", policyUpdate.now);
		expect(await listResidencyProviders(db)).toEqual([member]);
		await recordResidencyExecution(db, receipt);
		await recordResidencyExecution(db, receipt);
		await expect(
			recordResidencyExecution(db, { ...receipt, policyRevision: 2 }),
		).rejects.toThrow("receipt conflict");
	} finally {
		await pg.close();
	}
});
