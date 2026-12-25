import { afterAll, expect, test, vi } from "vite-plus/test";
import type { Env } from "./env.ts";
import { copyPostgresServer } from "./postgres-fixture.ts";
import { handleShipLock } from "./ship-lock.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const server = copyPostgresServer();
afterAll(server.close);

const shipLockMigration = CORE_COPY_MIGRATIONS.find((m) =>
	m.name.endsWith("_ship_lock_state"),
)!;

test("one grant wins; stale owners cannot undo a later grant", async () => {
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
		await db.exec(shipLockMigration.sql);
		expect(await acquire(a)).toBe(409);
		expect(await inspect()).toEqual({
			active: false,
			ever_granted: false,
			holder: null,
		});
		await db.exec("UPDATE ship_lock_state SET active = true");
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

test("retired cutover routes cannot access the backup, even with admin credentials", async () => {
	const { default: worker } = await import("./index.ts");
	const env = { CORE_COPY_ADMIN_TOKEN: "secret" } as Env;
	const post = (path: string, token: string) =>
		worker.fetch(
			new Request(`https://example.test/${path}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
			}),
			env,
		);
	for (const path of [
		"copy",
		"verify",
		"capture",
		"replay",
		"delta",
		"insert-only",
		"reset",
		"run",
		"ship-lock/activate",
		"ship-lock/deactivate",
	])
		expect((await post(path, "secret")).status).toBe(404);
	for (const action of ["inspect", "acquire", "assert", "release"])
		expect((await post(`ship-lock/${action}`, "wrong")).status).toBe(401);
});
