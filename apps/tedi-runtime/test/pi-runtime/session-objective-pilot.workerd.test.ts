import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import type { PiRuntimeFixture } from "./worker";

it("replays the isolated session and objective after the object restarts", async () => {
	const { PI_TEST } = env as unknown as {
		PI_TEST: DurableObjectNamespace<PiRuntimeFixture>;
	};
	const id = PI_TEST.idFromName(crypto.randomUUID());
	const request = (
		phase: "prepare" | "verify" | "cleanup",
		headers: Record<string, string> = {},
	) =>
		new Request("https://fixture.invalid/__admin/session-objective-pilot", {
			method: "POST",
			headers: {
				"X-Tedi-Org-Id": "fixture-org",
				"X-Tedi-Id": "fixture-tedi",
				"X-Tedix-Admin-Token": "pi-native-fixture-token",
				...headers,
			},
			body: JSON.stringify({ phase }),
		});
	const agent = PI_TEST.get(id);
	expect(
		(
			await agent.fetch(
				request("prepare", {
					"X-Tedix-Admin-Token": "",
					"X-Service-Binding": "true",
				}),
			)
		).status,
	).toBe(403);
	expect(
		(await agent.fetch(request("prepare", { "X-Tedi-Id": "other-tedi" })))
			.status,
	).toBe(404);
	const prepared = await agent.fetch(request("prepare"));
	expect(prepared.status).toBe(200);
	const before = await prepared.json<{
		objectId: string;
		fixture: { instanceId: string };
	}>();
	expect((await agent.fetch(request("verify"))).status).toBe(409);

	await abortAllDurableObjects();
	const restarted = PI_TEST.get(id);
	const verified = await restarted.fetch(request("verify"));
	expect(verified.status).toBe(200);
	const after = await verified.json<{ instanceId: string }>();
	expect(after).toMatchObject({
		objectId: before.objectId,
		fixture: before.fixture,
		replay: { session: true, objective: true },
		denials: ["wrong_tedi", "stale_entitlement"],
	});
	expect(after.instanceId).not.toBe(before.fixture.instanceId);

	expect((await restarted.fetch(request("cleanup"))).status).toBe(200);
	await runInDurableObject(restarted, (_, state) => {
		expect(
			state.storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE name LIKE 'wave_4b1_%' OR name IN ('agent_session_states','agent_objectives','agent_session_objective_ops','agent_entitlement_floor')",
				)
				.toArray(),
		).toEqual([]);
	});
});
