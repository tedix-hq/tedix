import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyRevisions,
	readCurrentRunnerPolicy,
} from "./runner-policy";
import { getOrgSecret } from "./organization-secrets";

it("keeps runner policy revisions per organization and fences a stale edit", async () => {
	const { db, engine, close } = await createPGliteFacade();
	try {
		await engine.exec(
			"CREATE TABLE organizations (id text PRIMARY KEY); INSERT INTO organizations VALUES ('first'), ('second');",
		);
		for (const migration of [
			"20261130122302_runner_policy",
			"20261130220451_runner-policy-reason",
		])
			await engine.exec(
				readFileSync(
					new URL(
						`../../drizzle-pg/${migration}/migration.sql`,
						import.meta.url,
					),
					"utf8",
				),
			);
		const updatedAt = "2026-11-30T12:20:00.000Z";
		const save = (
			organizationId: string,
			expectedRevision: number,
			updatedBy: string,
			nearLimitPercent: number,
			reason?: string,
		) =>
			appendRunnerPolicyRevision(db, {
				organizationId,
				expectedRevision,
				updatedAt,
				updatedBy,
				reason,
				policy: {
					routing: {
						version: 1,
						nearLimitPercent,
						signalMaxAgeMs: 300_000,
						rules: [
							{ name: "default", tags: [], risks: [], sizes: [], routes: [] },
						],
					},
					runners: ["codex"],
				},
			});
		await save("first", 0, "first-owner", 10);
		await save("second", 0, "second-owner", 40);
		const cached = (await readCurrentRunnerPolicy(db, "first"))!;
		expect(await readCurrentRunnerPolicy(db, "first", cached)).toBe(cached);
		expect(await save("first", 1, "first-owner", 20)).toMatchObject({
			revision: 2,
			updatedAt,
			updatedBy: "first-owner",
		});
		expect(await save("first", 1, "stale-editor", 30)).toBeUndefined();
		expect(
			await save("first", 2, "routing-retune", 25, "leader established"),
		).toMatchObject({ revision: 3, reason: "leader established" });
		expect(await readCurrentRunnerPolicy(db, "first", cached)).toMatchObject({
			revision: 3,
			policy: { routing: { nearLimitPercent: 25 } },
		});
		expect(
			(await listRunnerPolicyRevisions(db, "first", 20)).map(
				({ revision, reason, policy }) => [
					revision,
					policy.routing.nearLimitPercent,
					reason ?? null,
				],
			),
		).toEqual([
			[3, 25, "leader established"],
			[2, 20, null],
			[1, 10, null],
		]);
		expect(await listRunnerPolicyRevisions(db, "second", 20)).toMatchObject([
			{
				revision: 1,
				updatedBy: "second-owner",
				policy: { routing: { nearLimitPercent: 40 } },
			},
		]);

		// jsonb sorts object keys, so the saved source order must be explicit.
		const providers = platformRunnerPolicy.providers!;
		const shown = Object.keys(providers).reverse();
		await appendRunnerPolicyRevision(db, {
			organizationId: "second",
			expectedRevision: 1,
			updatedAt,
			updatedBy: "second-owner",
			policy: {
				...platformRunnerPolicy,
				providers: Object.fromEntries(shown.map((id) => [id, providers[id]!])),
			},
		});
		const [saved] = await listRunnerPolicyRevisions(db, "second", 1);
		expect(
			orderedProviders(saved!.policy.providers!, saved!.policy.sourceOrder).map(
				([id]) => id,
			),
		).toEqual(shown);

		await engine.exec(`
			CREATE TABLE organization_secrets (
				id text PRIMARY KEY, organization_id text NOT NULL, name text NOT NULL,
				encrypted_value text NOT NULL, hint text, key_version bigint DEFAULT 1,
				created_by text, created_at text NOT NULL, updated_at text NOT NULL,
				UNIQUE (organization_id, name)
			);
		`);
		const importGateway = (expectedRevision: number, name: string) =>
			appendRunnerPolicyRevision(db, {
				organizationId: "first",
				expectedRevision,
				updatedAt,
				updatedBy: "first-admin",
				policy: platformRunnerPolicy,
				newSecrets: [{ name, encryptedValue: "ciphertext", hint: "...abcd" }],
			});
		expect(await importGateway(3, "GATEWAY_KEY")).toMatchObject({
			revision: 4,
			updatedBy: "first-admin",
		});
		expect(await getOrgSecret(db, "first", "GATEWAY_KEY")).toMatchObject({
			encryptedValue: "ciphertext",
			hint: "...abcd",
		});
		expect(await importGateway(3, "STALE_KEY")).toBeUndefined();
		expect(await getOrgSecret(db, "first", "STALE_KEY")).toBeUndefined();
		await expect(importGateway(4, "GATEWAY_KEY")).rejects.toThrow();
		expect(await listRunnerPolicyRevisions(db, "first", 1)).toMatchObject([
			{ revision: 4, policy: platformRunnerPolicy },
		]);
	} finally {
		await close();
	}
});
