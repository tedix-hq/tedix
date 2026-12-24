import { afterAll, expect, test } from "vite-plus/test";
import type { Env } from "./env.ts";
import { copyPostgresServer } from "./postgres-fixture.ts";
import { handleShipLock } from "./ship-lock.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";

const server = copyPostgresServer();
afterAll(server.close);

test("one grant wins; stale owners and rollback cannot undo a later grant", async () => {
	await server.withPg(async (db) => {
		const surface = "production-migration";
		const a = {
			surface,
			owner_token: "owner-a",
			target_sha: "a".repeat(40),
			started_at: 1,
			github_run_id: "12",
			github_job_id: "34",
		};
		const b = { ...a, owner_token: "owner-b" };
		const call = (action: Parameters<typeof handleShipLock>[0], body: object) =>
			handleShipLock(
				action,
				new Request(`https://example.test/ship-lock/${action}`, {
					method: "POST",
					body: JSON.stringify(body),
				}),
				{ HYPERDRIVE: { connectionString: db.connectionString } } as Env,
			);
		const inspect = () => call("inspect", { surface }).then((r) => r.json());
		const acquire = (holder: typeof a, previous?: typeof a) =>
			call("acquire", { holder, previous }).then((r) => r.status);
		expect(await acquire(a)).toBe(503);
		const migration = CORE_COPY_MIGRATIONS.find((m) =>
			m.name.endsWith("_ship_lock_state"),
		)!;
		await db.exec(migration.sql);
		expect(await acquire(a)).toBe(409);
		expect(await inspect()).toEqual({
			active: false,
			ever_granted: false,
			holder: null,
		});
		const activate = () =>
			db.exec(
				"UPDATE ship_lock_state SET active=true WHERE NOT active AND NOT ever_granted",
			);
		const rollback = () =>
			db.query(
				"UPDATE ship_lock_state SET active=false WHERE active AND NOT ever_granted RETURNING active",
			);
		await activate();
		const [grant, undo] = await Promise.all([acquire(a), rollback()]);
		expect([grant, undo.rows.length]).toEqual(
			grant === 200 ? [200, 0] : [409, 1],
		);
		if (grant === 200)
			expect((await call("release", { holder: a })).status).toBe(200);
		else await activate();
		const race = await Promise.all([acquire(a), acquire(b)]);
		expect([...race].sort()).toEqual([200, 409]);
		const [old, next] = race[0] === 200 ? [a, b] : [b, a];
		expect(await inspect()).toEqual({
			active: true,
			ever_granted: true,
			holder: old,
		});
		expect(await acquire(old)).toBe(200);
		expect(await acquire(next, { ...old, github_run_id: "13" })).toBe(409);
		expect(await acquire(next, old)).toBe(200);
		expect((await call("assert", { holder: old })).status).toBe(409);
		expect((await call("release", { holder: old })).status).toBe(409);
		expect((await call("assert", { holder: next })).status).toBe(200);
		expect((await call("release", { holder: next })).status).toBe(200);
		expect(await acquire(next, old)).toBe(409);
		expect((await rollback()).rows).toHaveLength(0);
		expect(await inspect()).toEqual({
			active: true,
			ever_granted: true,
			holder: null,
		});
		const manual = { ...a, github_run_id: null, github_job_id: null };
		expect((await call("acquire", { holder: manual })).status).toBe(200);
		expect(
			(await call("acquire", { holder: b, previous: manual })).status,
		).toBe(400);
		expect(
			(await call("acquire", { holder: { ...b, started_at: "1" } })).status,
		).toBe(400);
	});
}, 120000);
