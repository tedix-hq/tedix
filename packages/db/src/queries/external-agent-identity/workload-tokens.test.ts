import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { consumeExternalAgentWorkloadToken } from "./workload-tokens";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org-1','Example','example');
		INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('principal-1','org-1','ci','CI','workload','github','user','owner');
	`);
	return { db, engine };
}

const base = {
	id: "use-1",
	organizationId: "org-1",
	principalId: "principal-1",
	issuer: "https://token.actions.githubusercontent.com",
	subject: "repo:tedix-hq/tedix:environment:production",
	audience: "https://api.tedix.dev/external-agent/session-exchange",
	jti: "run-1",
	externalSessionKey: "github-actions:123",
	tokenIssuedAt: "2026-08-24T00:00:00.000Z",
	tokenExpiresAt: "2026-08-24T00:05:00.000Z",
	consumedAt: "2026-08-24T00:00:01.000Z",
};

describe("consumeExternalAgentWorkloadToken", () => {
	it("atomically accepts an issuer+jti only once", async () => {
		const { db, engine } = await fixture();
		await expect(consumeExternalAgentWorkloadToken(db, base)).resolves.toBe(
			true,
		);
		await expect(
			consumeExternalAgentWorkloadToken(db, {
				...base,
				id: "use-2",
				externalSessionKey: "github-actions:replay",
			}),
		).resolves.toBe(false);
		const { rows } = await engine.query(
			"SELECT id, external_session_key FROM external_agent_workload_token_uses",
		);
		expect(rows).toEqual([
			{ id: "use-1", external_session_key: "github-actions:123" },
		]);
	});

	it("does not collide across distinct issuer token identifiers", async () => {
		const { db } = await fixture();
		await expect(consumeExternalAgentWorkloadToken(db, base)).resolves.toBe(
			true,
		);
		await expect(
			consumeExternalAgentWorkloadToken(db, {
				...base,
				id: "use-2",
				jti: "run-2",
			}),
		).resolves.toBe(true);
	});
});
