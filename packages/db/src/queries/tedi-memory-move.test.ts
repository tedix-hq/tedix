import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createDbClient } from "../client";
import { organizations } from "../schema/organizations";
import { tediMemoryDocuments } from "../schema/tedi-memory";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedStore } from "../test/migrated-stores";
import { tenantStoreMigrations } from "../tenant-store/migrations";
import {
	authorizeMemoryOwner,
	type MemoryOwnerAccess,
} from "../tenant-store/memory-owner";
import {
	getTediMemoryStoreRoute,
	TEDI_MEMORY_MOVING_MESSAGE,
} from "./tedi-memory";
import { TediMemoryAdapter } from "./tedi-memory-adapter";
import {
	abortTediMemoryImport,
	importTediMemoryToOwner,
	restoreTediMemoryToShared,
	type TediMemoryOwnerPort,
} from "./tedi-memory-move";
import {
	executeOwnedTediMemory,
	executeTediMemoryMove,
	type TediMemoryMoveOperation,
} from "./tedi-memory-owner";
import {
	sharedTediMemoryStore,
	type TediMemoryQuery,
} from "./tedi-memory-store";

const ORG = "fictional-org";
const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

async function fixture() {
	const { db: shared, close } = await createMigratedStore("postgres");
	onTestFinished(close);
	await shared.insert(coreTable(shared, organizations)).values([
		{ id: ORG, name: "Fictional", slug: "fictional" },
		{ id: "fictional-other", name: "Other", slug: "other" },
	]);
	await shared.insert(coreTable(shared, tedis)).values(
		[
			["tedi-a", ORG],
			["tedi-b", ORG],
			["tedi-elsewhere", "fictional-other"],
		].map(([id, organizationId]) => ({
			id: id!,
			organizationId: organizationId!,
			slug: id!,
			name: id!,
		})),
	);
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	for (const migration of Object.values(tenantStoreMigrations))
		sqlite.exec(migration);
	sqlite
		.prepare(
			"INSERT INTO memory_store_identity VALUES (1,?,'organization',?,?)",
		)
		.run(ORG, ORG, "2026-12-12T09:00:00.000Z");
	const local = createDbClient(createD1Facade(sqlite));
	const access: MemoryOwnerAccess = {
		organizationId: ORG,
		principalId: "operator:test",
		workspaceIds: [],
	};
	const move = (operation: TediMemoryMoveOperation) =>
		executeTediMemoryMove(local, ORG, operation) as Promise<never>;
	const owner: TediMemoryOwnerPort = {
		state: () => move({ kind: "state" }),
		setState: (state) => move({ kind: "setState", state }),
		page: (afterId) => move({ kind: "page", afterId }),
		clear: () => move({ kind: "clear" }),
		put: (rows) => move({ kind: "put", rows }),
		read: (tediId, query) => move({ kind: "read", tediId, query }),
		refusesOtherOrganization: async () => {
			try {
				authorizeMemoryOwner(
					{ kind: "organization", organizationId: "fictional-other" },
					access,
				);
				return false;
			} catch {
				return true;
			}
		},
	};
	const gateway = (tediId: string) => (query: TediMemoryQuery) =>
		executeOwnedTediMemory(local, ORG, tediId, query);
	const sharedMemory = (tediId: string) => {
		const scope = { organizationId: ORG, tediId };
		return new TediMemoryAdapter(sharedTediMemoryStore(shared, scope), scope);
	};
	const input = { organizationId: ORG, actor: "operator:test", shared, owner };
	const sharedRows = () =>
		shared
			.select()
			.from(coreTable(shared, tediMemoryDocuments))
			.orderBy(coreTable(shared, tediMemoryDocuments).id);
	const ownerRows = () =>
		local.select().from(tediMemoryDocuments).orderBy(tediMemoryDocuments.id);
	return { shared, sharedMemory, owner, gateway, input, sharedRows, ownerRows };
}

const provenance = (id: string) => ({
	actor: { id, kind: "tedi" as const, organizationId: ORG },
	source: { surface: "tedi_memory" },
});

it("imports one organization exactly, serves it from the owner and restores it", async () => {
	const f = await fixture();
	const a = f.sharedMemory("tedi-a");
	await a.write({
		key: "core/",
		value: { project: "Ships on Fridays." },
		provenance: provenance("tedi-a"),
		writtenAt: "2026-12-10T09:00:00.000Z",
	});
	const second = await a.write({
		key: "core/",
		value: { project: "Ships on Fridays.\nReviews first." },
		provenance: provenance("tedi-a"),
		writtenAt: "2026-12-10T10:00:00.000Z",
	});
	await a.review(second.revisionId, "approve", {
		id: "reviewer",
		kind: "user",
	});
	await a.write({
		key: "deploys",
		value: { description: "How deploys go", content: "Staging first." },
		provenance: provenance("tedi-a"),
	});
	await f.sharedMemory("tedi-b").write({
		key: "deploys",
		value: { description: "Their note", content: "Private to b." },
		provenance: provenance("tedi-b"),
	});
	const elsewhere = new TediMemoryAdapter(
		sharedTediMemoryStore(f.shared, {
			organizationId: "fictional-other",
			tediId: "tedi-elsewhere",
		}),
		{ organizationId: "fictional-other", tediId: "tedi-elsewhere" },
	);
	await elsewhere.write({
		key: "core/",
		value: { project: "Other organization" },
		provenance: provenance("tedi-elsewhere"),
	});

	// Nothing is served from the owner object before the switch.
	await expect(
		f.gateway("tedi-a")({ operation: "notes", input: {} }),
	).rejects.toThrow(TEDI_MEMORY_MOVING_MESSAGE);

	const imported = await importTediMemoryToOwner(f.input);
	expect(imported).toMatchObject({ status: "switched", plane: "owner" });
	if (imported.status !== "switched") throw new Error("not switched");
	expect(imported.report).toMatchObject({
		ok: true,
		source: { rows: 4 },
		target: { rows: 4 },
		missing: [],
		unexpected: [],
		changed: [],
		queries: { mismatched: [] },
		denial: { otherTedi: true, otherOrganization: true },
	});
	expect(imported.report.source.digest).toBe(imported.report.target.digest);
	expect(imported.report.queries.compared).toBe(2 * 2 + 3 * 3);
	// Ids, authors, timestamps and revision provenance are kept as stored.
	const sharedOrgRows = (await f.sharedRows()).filter(
		(row) => row.organizationId === ORG,
	);
	expect(await f.ownerRows()).toEqual(sharedOrgRows);
	expect(await getTediMemoryStoreRoute(f.shared, ORG)).toBe("owner");
	expect(await importTediMemoryToOwner(f.input)).toMatchObject({
		status: "unchanged",
	});

	// The shared store refuses this organization's writes; others are unaffected.
	await expect(
		a.write({
			key: "late",
			value: { description: "Late", content: "Too late." },
			provenance: provenance("tedi-a"),
		}),
	).rejects.toThrow(TEDI_MEMORY_MOVING_MESSAGE);
	await elsewhere.write({
		key: "core/",
		value: { project: "Still writable" },
		provenance: provenance("tedi-elsewhere"),
	});

	// The owner serves reads and writes, and keeps tedis apart.
	const ownerA = new TediMemoryAdapter(f.gateway("tedi-a") as never, {
		organizationId: ORG,
		tediId: "tedi-a",
	});
	expect((await ownerA.read("core/"))?.approved?.revisionId).toBe(
		second.revisionId,
	);
	expect(
		await f.gateway("tedi-b")({
			operation: "revision",
			input: { revisionId: second.revisionId },
		}),
	).toBeNull();
	const ownerWrite = await ownerA.write({
		key: "deploys",
		value: { description: "How deploys go", content: "Staging, then prod." },
		provenance: provenance("tedi-a"),
	});

	const restored = await restoreTediMemoryToShared(f.input);
	expect(restored).toMatchObject({
		status: "switched",
		plane: "shared",
		report: { ok: true, source: { rows: 5 }, skippedTedis: [] },
	});
	expect(await getTediMemoryStoreRoute(f.shared, ORG)).toBe("shared");
	expect(
		(await f.sharedRows()).filter((row) => row.organizationId === ORG),
	).toEqual(await f.ownerRows());
	expect(
		(await f.sharedMemory("tedi-a").read("deploys"))?.current.revisionId,
	).toBe(ownerWrite.revisionId);
	// The released owner keeps its rows to read, but takes no writes.
	await expect(
		ownerA.write({
			key: "deploys",
			value: null,
			provenance: provenance("tedi-a"),
		}),
	).rejects.toThrow(TEDI_MEMORY_MOVING_MESSAGE);
	expect(await ownerA.history("deploys")).toHaveLength(2);
});

it("holds the fence when parity fails, and an abort returns the shared store", async () => {
	const f = await fixture();
	const a = f.sharedMemory("tedi-a");
	await a.write({
		key: "core/",
		value: { project: "One" },
		provenance: provenance("tedi-a"),
	});
	await a.write({
		key: "deploys",
		value: { description: "Deploys", content: "Staging first." },
		provenance: provenance("tedi-a"),
	});
	const dropped = (await f.sharedRows())[0]!.id;
	const lossy = {
		...f.input,
		owner: {
			...f.input.owner,
			put: (rows: Parameters<TediMemoryOwnerPort["put"]>[0]) =>
				f.owner.put(rows.filter((row) => row.id !== dropped)),
		},
	};
	const failed = await importTediMemoryToOwner(lossy);
	expect(failed).toMatchObject({
		status: "parity_failed",
		plane: "importing",
		report: { ok: false, missing: [dropped] },
	});
	expect(await f.owner.state()).toBe("importing");
	await expect(
		a.write({
			key: "core/",
			value: { project: "Two" },
			provenance: provenance("tedi-a"),
		}),
	).rejects.toThrow(TEDI_MEMORY_MOVING_MESSAGE);
	expect(await restoreTediMemoryToShared(f.input)).toMatchObject({
		status: "refused",
	});

	expect(await abortTediMemoryImport(f.input)).toMatchObject({
		plane: "shared",
	});
	expect(await f.owner.state()).toBe("released");
	await a.write({
		key: "core/",
		value: { project: "Two" },
		provenance: provenance("tedi-a"),
	});
	// A later import starts the copy again from the current shared rows.
	expect(await importTediMemoryToOwner(f.input)).toMatchObject({
		status: "switched",
		report: { ok: true, source: { rows: 3 } },
	});
});
