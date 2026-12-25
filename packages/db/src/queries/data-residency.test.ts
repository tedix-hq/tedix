import { postgresClientView } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { it, expect, vi } from "vite-plus/test";
import {
	getOrganizationResidencyPolicy,
	setOrganizationResidencyPolicy,
	listResidencyProviders,
	publishResidencyProvider,
	recordResidencyExecution,
} from "./data-residency";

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

it("shares pending policy reads across clients and refreshes after a write or expiry", async () => {
	const queries: string[] = [];
	const pg = await createMigratedPostgres((sql) => queries.push(sql));
	const { db, engine } = pg;
	const readPolicy = () =>
		getOrganizationResidencyPolicy(postgresClientView(db), "org_lark");
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
	try {
		await engine.exec(
			"INSERT INTO organizations (id, name, slug) VALUES ('org_lark','Lark','lark')",
		);
		await Promise.all([readPolicy(), readPolicy()]);
		expect(queries).toHaveLength(1);

		await setOrganizationResidencyPolicy(db, policyUpdate);
		expect(await readPolicy()).toMatchObject({ mode: "eu" });
		await engine.exec(
			"UPDATE organization_residency_policies SET mode='unrestricted'",
		);
		expect(await readPolicy()).toMatchObject({ mode: "eu" });
		clock.mockReturnValue(Date.now() + 60_000);
		expect(await readPolicy()).toMatchObject({ mode: "unrestricted" });
	} finally {
		clock.mockRestore();
		await pg.close();
	}
});

it("preserves policy isolation, atomic audit, immutable catalog revisions and receipt replay on Postgres", async () => {
	const pg = await createMigratedPostgres();
	try {
		const { db, engine } = pg;
		await engine.exec(
			"INSERT INTO organizations (id, name, slug) VALUES ('org_lark','Lark','lark'),('org_elm','Elm','elm')",
		);
		await setOrganizationResidencyPolicy(db, policyUpdate);
		expect(await getOrganizationResidencyPolicy(db, "org_elm")).toBeNull();
		await expect(
			setOrganizationResidencyPolicy(db, policyUpdate),
		).rejects.toThrow("revision conflict");
		await expect(
			setOrganizationResidencyPolicy(db, {
				...nextPolicy,
				organizationId: "org_elm",
			}),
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
		await expect(
			publishResidencyProvider(db, member, "operator", policyUpdate.now),
		).rejects.toMatchObject({ cause: { code: "23505" } });
		expect(await listResidencyProviders(db)).toEqual([member]);
		const disabled = { ...member, revision: 2, enabled: false };
		await publishResidencyProvider(db, disabled, "operator", policyUpdate.now);
		expect(await listResidencyProviders(db)).toEqual([disabled]);

		await recordResidencyExecution(db, receipt);
		await recordResidencyExecution(db, {
			...receipt,
			createdAt: "2026-10-18T00:01:00.000Z",
		});
		await expect(
			recordResidencyExecution(db, { ...receipt, policyRevision: 2 }),
		).rejects.toThrow("receipt conflict");
		expect(
			(
				await engine.query(
					"SELECT policy_revision, credential_ref, created_at FROM residency_execution_receipts",
				)
			).rows,
		).toEqual([
			{
				policy_revision: 1,
				credential_ref: receipt.credentialRef,
				created_at: receipt.createdAt,
			},
		]);
	} finally {
		await pg.close();
	}
});
