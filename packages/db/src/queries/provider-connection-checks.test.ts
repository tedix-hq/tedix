import { expect, it } from "vite-plus/test";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	listDueProviderConnectionChecks,
	listProviderConnectionChecks,
	saveProviderConnectionCheck,
} from "./provider-connection-checks";

it("keeps daily results scoped to the enabled provider and current credential", async () => {
	const { db, engine, close } = await createPGliteFacade();
	const first = "2026-12-12T00:33:00.000Z";
	const next = "2026-12-13T00:33:00.000Z";
	try {
		await engine.exec(`
			CREATE TABLE organizations (id text PRIMARY KEY, metadata jsonb);
			CREATE TABLE organization_secrets (
				id text, organization_id text, name text, key_version bigint, updated_at text
			);
			CREATE TABLE runner_policy_revisions (
				organization_id text, revision integer, policy jsonb
			);
			INSERT INTO organizations VALUES ('test', '{"otherSetting":true}'), ('neighbor', NULL);
			INSERT INTO organization_secrets VALUES
				('s1', 'test', 'OPENAI_KEY', 1, '${first}'),
				('s2', 'test', 'GATEWAY_KEY', 1, '${first}'),
				('s3', 'test', 'GATEWAY_TEAM', 1, '${first}');
			INSERT INTO runner_policy_revisions VALUES
				('test', 1, '{"providers":{"old":{"enabled":true,"kind":"api_key","apiKey":{"secretRef":"OPENAI_KEY"}}}}'),
				('test', 2, '{"providers":{
					"key/openai":{"enabled":true,"kind":"api_key","apiKey":{"secretRef":"OPENAI_KEY"}},
					"gateway/acme":{"enabled":true,"kind":"gateway","gateway":{"keySecretRef":"GATEWAY_KEY","headerSecretRefs":{"x-team":"GATEWAY_TEAM"}}},
					"gateway/off":{"enabled":false,"kind":"gateway","gateway":{"keySecretRef":"OFF_KEY"}}
				}}'),
				('neighbor', 1, '{}');
		`);
		const due = await listDueProviderConnectionChecks(db, first, 10);
		expect(due.map((provider) => provider.providerId)).toEqual([
			"gateway/acme",
			"key/openai",
		]);
		const [gateway, key] = due;
		await Promise.all([
			saveProviderConnectionCheck(db, key!, { checkedAt: first, ok: true }),
			saveProviderConnectionCheck(db, gateway!, {
				checkedAt: first,
				ok: false,
			}),
		]);
		expect(await listProviderConnectionChecks(db, "test")).toEqual(
			expect.arrayContaining([
				{ providerId: "key/openai", checkedAt: first, ok: true },
				{ providerId: "gateway/acme", checkedAt: first, ok: false },
			]),
		);
		expect(await listProviderConnectionChecks(db, "neighbor")).toEqual([]);
		expect(
			await listDueProviderConnectionChecks(db, "2026-12-11T23:33:00.000Z", 10),
		).toEqual([]);
		expect(await listDueProviderConnectionChecks(db, first, 10)).toHaveLength(
			2,
		);
		await engine.exec(
			"UPDATE organization_secrets SET key_version = 2 WHERE id = 's1'",
		);
		expect(await listProviderConnectionChecks(db, "test")).toEqual([
			{ providerId: "gateway/acme", checkedAt: first, ok: false },
		]);
		const [rotated] = await listDueProviderConnectionChecks(
			db,
			"2026-12-11T23:33:00.000Z",
			10,
		);
		expect(rotated?.providerId).toBe("key/openai");
		await saveProviderConnectionCheck(db, rotated!, {
			checkedAt: next,
			ok: false,
		});
		await saveProviderConnectionCheck(db, key!, { checkedAt: first, ok: true });
		expect(await listProviderConnectionChecks(db, "test")).toContainEqual({
			providerId: "key/openai",
			checkedAt: next,
			ok: false,
		});
		await engine.exec(
			"UPDATE organization_secrets SET key_version = 2 WHERE id = 's3'",
		);
		expect(await listProviderConnectionChecks(db, "test")).toEqual([
			{ providerId: "key/openai", checkedAt: next, ok: false },
		]);
		expect(
			(
				await engine.query(
					"SELECT metadata FROM organizations WHERE id = 'test'",
				)
			).rows[0],
		).toMatchObject({
			metadata: {
				otherSetting: true,
				providerConnectionChecks: {
					"key/openai": { checkedAt: next, ok: false },
				},
			},
		});
	} finally {
		await close();
	}
});
