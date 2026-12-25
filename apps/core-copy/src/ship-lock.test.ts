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
		await db.exec(shipLockMigration.sql);
		expect(await acquire(a)).toBe(409);
		expect(await inspect()).toEqual({
			active: false,
			ever_granted: false,
			holder: null,
		});
		const activate = () => call("activate", { confirm: "d1-fence-verified" });
		const rollback = () =>
			call("deactivate", { confirm: "before-first-grant" }).then(
				(r) => r.status,
			);
		await activate();
		const [grant, undo] = await Promise.all([acquire(a), rollback()]);
		expect([grant, undo]).toEqual(grant === 200 ? [200, 409] : [409, 200]);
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
		expect(await rollback()).toBe(409);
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

test("the switch needs the token and confirmation, and only moves before a grant", async () => {
	const { default: worker } = await import("./index.ts");
	await server.withPg(async (db) => {
		await db.exec(shipLockMigration.sql);
		const post = async (action: string, body: unknown, token = "secret") => {
			const response = await worker.fetch(
				new Request(`https://example.test/ship-lock/${action}`, {
					method: "POST",
					headers: { authorization: `Bearer ${token}` },
					body: JSON.stringify(body),
				}),
				{
					CORE_COPY_ADMIN_TOKEN: "secret",
					HYPERDRIVE: { connectionString: db.connectionString },
				} as Env,
			);
			return [response.status, await response.json()];
		};
		const on = { confirm: "d1-fence-verified" };
		const off = { confirm: "before-first-grant" };
		const activate = () => post("activate", on);
		const deactivate = () => post("deactivate", off);
		const refused = (active: boolean, ever_granted: boolean) => [
			409,
			{ error: "switch_refused", active, ever_granted },
		];
		const active = async () =>
			(await db.query("SELECT active FROM ship_lock_state")).rows[0]?.active;
		const refuseStrayCalls = async () => {
			const before = await active();
			for (const [action, body, other] of [
				["activate", on, off],
				["deactivate", off, on],
			] as const) {
				expect((await post(action, body, "wrong"))[0]).toBe(401);
				for (const stray of [{}, null, other, { ...body, force: true }])
					expect((await post(action, stray))[0]).toBe(400);
			}
			expect(await active()).toBe(before);
		};

		await refuseStrayCalls();
		expect(await deactivate()).toEqual(refused(false, false));
		expect(await activate()).toEqual([200, { active: true }]);
		expect(await activate()).toEqual(refused(true, false));
		await refuseStrayCalls();
		expect(await deactivate()).toEqual([200, { active: false }]);
		const race = await Promise.all([activate(), activate()]);
		expect(race.map(([status]) => status).sort()).toEqual([200, 409]);

		const holder = {
			surface: "production-migration",
			owner_token: "owner-a",
			target_sha: "a".repeat(40),
			started_at: 1,
			github_run_id: null,
			github_job_id: null,
		};
		expect((await post("acquire", { holder }))[0]).toBe(200);
		expect(await activate()).toEqual(refused(true, true));
		expect(await deactivate()).toEqual(refused(true, true));
		expect((await post("assert", { holder }))[0]).toBe(200);
		expect((await post("release", { holder }))[0]).toBe(200);
		expect(await activate()).toEqual(refused(true, true));
		expect(await deactivate()).toEqual(refused(true, true));
	});
}, 120000);
