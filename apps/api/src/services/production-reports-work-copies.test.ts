import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/context";
import * as cloudflare from "./production-reports-cloudflare";
import { deleteWorkCopies } from "./production-reports-work-copies";

afterEach(() => vi.restoreAllMocks());

/** A small installation: 201 shared calls and three stores, one without copies. */
async function installation(
	sharedCalls: number,
	check: (state: {
		run: () => Promise<
			Awaited<ReturnType<typeof deleteWorkCopies>>["rows"][number]
		>;
		live: Record<string, Record<string, number>>;
		saved: Map<string, string>;
		drops: string[];
		faults: { unreadable?: string; uncovered?: boolean; failDrop?: string };
	}) => Promise<void>,
) {
	const live: Record<string, Record<string, number>> = {
		a: { interactions: 1, work_records: 2 },
		b: { work_records: 3 },
		idle: {},
	};
	vi.spyOn(cloudflare, "listOrganizationStoreIds").mockResolvedValue(
		Object.keys(live),
	);
	const saved = new Map<string, string>();
	const drops: string[] = [];
	const faults: Parameters<typeof check>[0]["faults"] = {};
	const runtime = {
		organizationStoreCopies: async (ids: string[]) =>
			ids.map((id) =>
				faults.unreadable === id
					? { error: "unavailable" }
					: { bookmark: `${id}-point`, tables: { ...live[id] } },
			),
		async dropOrganizationStoreCopies(id: string) {
			if (faults.failDrop === id) return { error: "unavailable" };
			drops.push(id);
			const dropped = Object.keys(live[id] ?? {}).length;
			live[id] = {};
			return dropped;
		},
		organizationMachineCallCoverage: async ({ ids }: { ids: string[] }) =>
			faults.uncovered ? 0 : ids.length,
	};
	const env = {
		WORKSPACE_RUNTIME: runtime,
		TEDI_R2_BUCKET: {
			put: async (key: string, text: string) => saved.set(key, text),
			get: async (key: string) => {
				const text = saved.get(key);
				return text === undefined ? null : { text: async () => text };
			},
		},
		PRODUCTION_WRITE_REPORT_GRANTS: JSON.stringify({
			delete_work_copies: {
				approvalRequestId: "66666666-6666-4666-8666-666666666666",
				executorId: "runner",
				copies: { sharedCalls, tables: { interactions: 1, work_records: 5 } },
			},
		}),
	};
	const pg = await createPGliteFacade();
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
		await check({
			live,
			saved,
			drops,
			faults,
			run: async () =>
				(
					await deleteWorkCopies({
						context: { db: pg.db, env } as unknown as BaseContext,
						organizationId: "org",
						deadline: Date.now() + 30_000,
						now: new Date(),
					})
				).rows[0]!,
		});
	} finally {
		await pg.close();
	}
}

it("saves the backup first, deletes in the next call, and resumes after an interruption", () =>
	installation(201, async ({ run, saved, drops, faults }) => {
		expect(await run()).toMatchObject({
			step: "backup",
			callsBackedUp: 201,
			rowsBackedUp: 6,
		});
		expect(drops).toEqual([]);
		const texts = [...saved.values()].map((text) => JSON.parse(text));
		expect(
			new Set(
				texts
					.filter(Array.isArray)
					.flat()
					.map((r) => r.id),
			).size,
		).toBe(201);
		expect(texts.find((v) => !Array.isArray(v)).stores[0].bookmark).toBe(
			"a-point",
		);

		faults.failDrop = "b";
		expect(await run()).toMatchObject({ storesFailed: 1, rowsLeft: 3 });
		faults.failDrop = undefined;
		expect(await run()).toMatchObject({ rowsLeft: 0, tablesLeft: 0 });
		expect(drops).toEqual(["a", "b"]);
	}));

it("keeps nothing usable when the shared calls differ from the approval", () =>
	installation(200, async ({ run, drops }) => {
		await expect(run()).rejects.toThrow("differs from the approved counts");
		await expect(run()).rejects.toThrow("differs from the approved counts");
		expect(drops).toEqual([]);
	}));

it("deletes nothing when a store or the calls no longer match the backup", () =>
	installation(201, async ({ run, live, drops, faults }) => {
		await run();
		live.b = { work_records: 4 };
		await expect(run()).rejects.toThrow("nothing deleted");
		live.b = { work_records: 3 };
		faults.uncovered = true;
		await expect(run()).rejects.toThrow("nothing deleted");
		faults.uncovered = false;
		faults.unreadable = "b";
		await expect(run()).rejects.toThrow("could not be read");
		expect(drops).toEqual([]);
	}));
