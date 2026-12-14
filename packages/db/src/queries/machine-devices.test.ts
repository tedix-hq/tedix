import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	createMachineDevice,
	listMachineDevices,
	revokeMachineDevice,
} from "./machine-devices";

let pg: Awaited<ReturnType<typeof createPGliteFacade>>;
beforeAll(async () => {
	pg = await createPGliteFacade();
	const migrations = [
		"20261214073003_machine_devices",
		"20261214114804_machine-devices-active-name",
	].map((migration) =>
		readFileSync(
			new URL(`../../drizzle-pg/${migration}/migration.sql`, import.meta.url),
			"utf8",
		),
	);
	await pg.engine.exec(`
		CREATE TABLE organizations (id text PRIMARY KEY);
		INSERT INTO organizations (id) VALUES ('org');
		${migrations.join("\n")}
	`);
});

afterAll(() => pg?.close());

it("retries a Postgres active-name collision when two Macs link together", async () => {
	const { db } = pg;
	const params = {
		orgId: "org",
		name: "Studio",
		keyHash: "a".repeat(64),
		ownerAccount: "user:member",
		linkedByUserId: "member",
		linkedByName: null,
		linkedAt: "2026-12-14T10:00:00.000Z",
	};
	const insert = vi.spyOn(db, "insert");
	const linked = await Promise.all([
		createMachineDevice(db, { ...params, id: "mac-a" }),
		createMachineDevice(db, { ...params, id: "mac-b" }),
	]);

	// Two links need three INSERTs only when one initial name loses the race.
	expect(insert).toHaveBeenCalledTimes(3);
	expect(linked.map((device) => device.name).sort()).toEqual([
		"Studio",
		"Studio (2)",
	]);
	expect(await listMachineDevices(db, { orgId: "org" })).toEqual(linked);

	const original = linked.find((device) => device.name === "Studio")!;
	await revokeMachineDevice(db, {
		orgId: params.orgId,
		deviceId: original.id,
		revokedByUserId: params.linkedByUserId,
		at: params.linkedAt,
	});
	await expect(
		createMachineDevice(db, { ...params, id: "mac-c", keyHash: "short" }),
	).rejects.toMatchObject({
		cause: { code: "23514", constraint: "chk_machine_devices_strings" },
	});
	await expect(
		createMachineDevice(db, { ...params, id: "mac-c" }),
	).resolves.toMatchObject({ name: "Studio" });
});
