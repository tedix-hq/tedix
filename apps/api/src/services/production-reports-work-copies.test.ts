import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/context";
import * as cloudflare from "./production-reports-cloudflare";
import { deleteWorkCopies } from "./production-reports-work-copies";

afterEach(() => vi.restoreAllMocks());

const approvedTables = { interactions: 1, work_records: 5 };

async function run(options: {
	sharedCalls?: number;
	recounted?: Record<string, number>;
	covered?: boolean;
	unreadable?: boolean;
}) {
	vi.spyOn(cloudflare, "listOrganizationStoreIds").mockResolvedValue([
		"a",
		"b",
		"idle",
	]);
	const pg = await createPGliteFacade();
	const saved = new Map<string, string>();
	const live: Record<string, Record<string, number>> = {
		a: { interactions: 1, work_records: 2 },
		b: { work_records: 3 },
		idle: {},
	};
	const drops: string[] = [];
	let reads = 0;
	const runtime = {
		async organizationStoreCopies(ids: string[]) {
			if (++reads === 2 && options.recounted) live.b = options.recounted;
			return ids.map((id) =>
				options.unreadable && id === "b"
					? { error: "unavailable" }
					: { bookmark: `${id}-point`, tables: { ...live[id] } },
			);
		},
		async dropOrganizationStoreCopies(id: string) {
			drops.push(id);
			const dropped = Object.keys(live[id] ?? {}).length;
			live[id] = {};
			return dropped;
		},
		async organizationMachineCallCoverage({ ids }: { ids: string[] }) {
			return options.covered === false ? 0 : ids.length;
		},
	};
	try {
		await pg.engine.exec(`
			CREATE TABLE machine_tool_calls (id text PRIMARY KEY, org_id text, machine_name text,
				tool text, input text, requested_by_type text, requested_by_id text, status text,
				result text, error text, claimed_by_reporter_id text, created_at text,
				claimed_at text, finished_at text, expires_at text);
			INSERT INTO machine_tool_calls (id, org_id, input)
				SELECT lpad(i::text, 4, '0'), 'org', 'input-' || i FROM generate_series(1,201) AS i;
			CREATE TABLE workstation_leases (org_id text, payload_revision text);
		`);
		const report = deleteWorkCopies({
			context: {
				db: pg.db,
				env: {
					WORKSPACE_RUNTIME: runtime,
					TEDI_R2_BUCKET: {
						put: async (key: string, text: string) => saved.set(key, text),
						get: async (key: string) => ({ text: async () => saved.get(key) }),
					},
					PRODUCTION_WRITE_REPORT_GRANTS: JSON.stringify({
						delete_work_copies: {
							approvalRequestId: crypto.randomUUID(),
							executorId: "runner",
							copies: {
								sharedCalls: options.sharedCalls ?? 201,
								tables: approvedTables,
							},
						},
					}),
				},
			} as unknown as BaseContext,
			organizationId: "org",
			deadline: Date.now() + 30_000,
			now: new Date(),
		});
		return {
			result: await report.catch((error: Error) => error),
			drops,
			saved,
		};
	} finally {
		await pg.close();
	}
}

it("backs up every call and recovery point before it drops the copies", async () => {
	const { result, drops, saved } = await run({});
	expect(result).toMatchObject({
		complete: true,
		rows: [
			{ callsBackedUp: 201, rowsBefore: 6, tablesDropped: 3, rowsLeft: 0 },
		],
	});
	expect(drops).toEqual(["a", "b"]);
	const texts = [...saved.values()].map((text) => JSON.parse(text));
	const manifest = texts.find((value) => !Array.isArray(value));
	expect(manifest.stores[0]).toMatchObject({ bookmark: "a-point" });
	expect(manifest.calls.pages).toHaveLength(2);
	expect(
		texts
			.filter(Array.isArray)
			.flat()
			.map((row) => row.input),
	).toHaveLength(201);
});

it.each([
	["the shared calls differ from the approval", { sharedCalls: 200 }],
	["a store changed after the backup", { recounted: { work_records: 4 } }],
	["a recent call is missing from its store", { covered: false }],
	["a store cannot be read", { unreadable: true }],
])("deletes nothing when %s", async (_, options) => {
	const { result, drops } = await run(options);
	expect(result).toBeInstanceOf(Error);
	expect(drops).toEqual([]);
});
