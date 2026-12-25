import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import { dropLeftoverTables } from "../../src/leftover-tables";
import type { PiRuntimeFixture } from "./worker";

const projection = (revision: number) => ({
	grantId: "private-delegation-check:fixture",
	grantRevision: revision,
	decisionId: "owner-permission:private-delegation-check:fixture",
	activityId: "activity-1",
	activityVersion: 3,
	expiresAt: null,
	level: "autonomous",
	tediId: "fixture-tedi",
	taskFamily: "triage",
	riskLevel: "low",
	actionPatterns: ["kernel.receive_delegation"],
	activityToolIds: ["read_file"],
	scope: {
		actions: ["kernel.receive_delegation"],
		toolIds: ["read_file"],
		environments: ["production"],
		spendPermission: "none",
		budgetPolicyId: null,
		constraints: {},
	},
});

it("checks an owner grant in scratch tables and leaves the tedi's store untouched", async () => {
	const { PI_TEST } = env as unknown as {
		PI_TEST: DurableObjectNamespace<PiRuntimeFixture>;
	};
	const agent = PI_TEST.get(PI_TEST.idFromName(crypto.randomUUID()));
	const request = (token: string) =>
		new Request("https://fixture.invalid/__admin/private-delegation-check", {
			method: "POST",
			headers: {
				"X-Tedi-Org-Id": "fixture-org",
				"X-Tedi-Id": "fixture-tedi",
				"X-Tedix-Admin-Token": token,
			},
			body: JSON.stringify({
				envelope: {
					version: "earned-delegation.v1",
					grantId: "private-delegation-check:fixture",
					grantRevision: 1,
					decisionId: "owner-permission:private-delegation-check:fixture",
					activityId: "activity-1",
					activityVersion: 3,
					taskFamily: "triage",
					riskLevel: "low",
					environment: "production",
					allowedToolIds: ["read_file"],
					expiresAt: null,
				},
				projections: {
					granted: projection(1),
					revoked: null,
					regranted: projection(2),
				},
			}),
		});
	expect((await agent.fetch(request("wrong"))).status).toBe(403);
	for (let run = 0; run < 2; run++) {
		const response = await agent.fetch(request("pi-native-fixture-token"));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: true,
			deployedSha: "fixture-sha",
			accepted: { granted: true, revoked: false, regranted: false },
		});
	}
	const tables = await runInDurableObject(agent, (_instance, state) =>
		state.storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE name LIKE '%delegation%'",
			)
			.toArray()
			.map(({ name }) => name),
	);
	expect(tables).toEqual([]);
});

it("drops a removed trial's tables and keeps the rest of the store", async () => {
	const { PI_TEST } = env as unknown as {
		PI_TEST: DurableObjectNamespace<PiRuntimeFixture>;
	};
	const agent = PI_TEST.get(PI_TEST.idFromName(crypto.randomUUID()));
	await runInDurableObject(agent, (_instance, state) => {
		const { sql } = state.storage;
		const tables = () =>
			sql
				.exec<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
				)
				.toArray()
				.map((row) => row.name);
		const before = tables();
		sql.exec(
			"CREATE TABLE agent_telegram_secret (id TEXT); CREATE TABLE wave_4b1_fixture (id INTEGER)",
		);
		dropLeftoverTables(sql);
		dropLeftoverTables(sql);
		expect(tables()).toEqual(before);
	});
});
