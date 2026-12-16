import { expect, it } from "vite-plus/test";
import { organizations, organizationSecrets } from "../schema-pg/core";
import { runnerPolicyRevisions } from "../schema-pg/runner-policy";
import { pgTableDdl } from "../test/pg-schema-ddl";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	deferProviderConnectionCheck,
	listDueProviderConnectionChecks,
	listProviderConnectionChecks,
	saveProviderConnectionCheck,
} from "./provider-connection-checks";

it("keeps daily results scoped to the enabled provider and current credential", async () => {
	const { db, engine, close } = await createPGliteFacade();
	const first = "2026-12-12T00:33:00.000Z";
	const next = "2026-12-13T00:33:00.000Z";
	try {
		for (const table of [
			organizations,
			organizationSecrets,
			runnerPolicyRevisions,
		]) {
			for (const ddl of pgTableDdl(table)) await engine.exec(ddl);
		}
		await engine.exec(`
			INSERT INTO organizations (id, name, slug, metadata) VALUES
				('test', 'Test', 'test', '{"otherSetting":true}'),
				('neighbor', 'Neighbor', 'neighbor', NULL);
			INSERT INTO organization_secrets
				(id, organization_id, name, encrypted_value, created_at, updated_at) VALUES
				('s1', 'test', 'OPENAI_KEY', 'fixture', '${first}', '${first}'),
				('s2', 'test', 'GATEWAY_KEY', 'fixture', '${first}', '${first}'),
				('s3', 'test', 'GATEWAY_TEAM', 'fixture', '${first}', '${first}');
			INSERT INTO runner_policy_revisions
				(organization_id, revision, policy, updated_at, updated_by) VALUES
				('test', 1, '{"providers":{"old":{"enabled":true,"kind":"api_key","apiKey":{"secretRef":"OPENAI_KEY"}}}}', '${first}', 'fixture'),
				('test', 2, '{"providers":{
					"key/openai":{"enabled":true,"kind":"api_key","apiKey":{"secretRef":"OPENAI_KEY"}},
					"gateway/acme":{"enabled":true,"kind":"gateway","gateway":{"keySecretRef":"GATEWAY_KEY","headerSecretRefs":{"x-team":"GATEWAY_TEAM"}}},
					"gateway/off":{"enabled":false,"kind":"gateway","gateway":{"keySecretRef":"OFF_KEY"}}
				}}', '${first}', 'fixture'),
				('neighbor', 1, '{}', '${first}', 'fixture');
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

it("filters deferrals before sorting and limiting, then retries them when due", async () => {
	const { db, engine, close } = await createPGliteFacade();
	const checkedAt = "2026-12-12T00:33:00.000Z";
	const deferredAt = "2026-12-13T00:33:00.000Z";
	try {
		for (const table of [
			organizations,
			organizationSecrets,
			runnerPolicyRevisions,
		]) {
			for (const ddl of pgTableDdl(table)) await engine.exec(ddl);
		}
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('test', 'Test', 'test');
			INSERT INTO runner_policy_revisions
				(organization_id, revision, policy, updated_at, updated_by)
			SELECT 'test', 1, jsonb_build_object('providers', jsonb_object_agg(
				id, '{"enabled":true,"kind":"api_key","apiKey":{"secretRef":"KEY"}}'::jsonb
			)), '${checkedAt}', 'fixture'
			FROM unnest(ARRAY['checked', 'other', 'unchecked']) AS provider(id);
		`);
		const [checked, other, unchecked] = await listDueProviderConnectionChecks(
			db,
			checkedAt,
			3,
		);
		await Promise.all([
			saveProviderConnectionCheck(db, checked!, { checkedAt, ok: false }),
			saveProviderConnectionCheck(db, other!, { checkedAt, ok: true }),
		]);
		const ids = async (cutoff: string, limit: number) =>
			(await listDueProviderConnectionChecks(db, cutoff, limit)).map(
				({ providerId }) => providerId,
			);
		expect(await ids(checkedAt, 2)).toEqual(["unchecked", "checked"]);
		await Promise.all([
			deferProviderConnectionCheck(db, unchecked!, deferredAt),
			deferProviderConnectionCheck(db, checked!, deferredAt),
		]);
		// A late tick cannot shorten a newer deferral.
		await deferProviderConnectionCheck(db, unchecked!, checkedAt);
		expect(
			(
				await engine.query(
					"SELECT metadata FROM organizations WHERE id = 'test'",
				)
			).rows[0],
		).toMatchObject({
			metadata: {
				providerConnectionCheckDeferrals: {
					checked: deferredAt,
					unchecked: deferredAt,
				},
			},
		});
		expect(await ids("2026-12-13T00:32:00.000Z", 2)).toEqual(["other"]);
		expect(await ids(deferredAt, 3)).toEqual(["unchecked", "checked", "other"]);
		expect(await listProviderConnectionChecks(db, "test")).toEqual(
			expect.arrayContaining([
				{ providerId: "checked", checkedAt, ok: false },
				{ providerId: "other", checkedAt, ok: true },
			]),
		);
		expect(await listProviderConnectionChecks(db, "test")).toHaveLength(2);
	} finally {
		await close();
	}
});
