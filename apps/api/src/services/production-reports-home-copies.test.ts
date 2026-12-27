import { afterEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/context";
import * as cloudflare from "./production-reports-cloudflare";
import { deleteHomePageCopies } from "./production-reports-home-copies";

afterEach(() => vi.restoreAllMocks());

const rows = (count: number) =>
	Array.from({ length: count }, (_, position) => ({
		kind: "home",
		page_key: "page",
		position,
		payload: `{"row":${position}}`,
	}));

function installation(counts: Record<string, number>) {
	const ids = [
		...Object.keys(counts),
		...Array.from({ length: 330 }, (_, i) => `empty-${i}`),
	];
	vi.spyOn(cloudflare, "listWorkspaceStoreIds").mockResolvedValue(ids);
	const live = new Map(
		Object.entries(counts).map(([id, count]) => [id, rows(count)]),
	);
	const saved = new Map<string, string>();
	const drops: string[] = [];
	const faults: { unreadable?: string; failDrop?: string } = {};
	const env = {
		WORKSPACE_RUNTIME: {
			async homePageCopies(page: string[]) {
				expect(page.length).toBeLessThanOrEqual(100);
				return page.map((id) => {
					if (faults.unreadable === id) return { error: "unavailable" };
					const found = live.get(id);
					return found ? { bookmark: `${id}-point`, rows: found } : null;
				});
			},
			async dropHomePageCopies(id: string) {
				if (faults.failDrop === id) return { error: "unavailable" };
				drops.push(id);
				const count = live.get(id)?.length ?? 0;
				live.delete(id);
				return count;
			},
		},
		TEDI_R2_BUCKET: {
			put: async (key: string, text: string) => saved.set(key, text),
			get: async (key: string) => {
				const text = saved.get(key);
				return text === undefined ? null : { text: async () => text };
			},
		},
		PRODUCTION_WRITE_REPORT_GRANTS: JSON.stringify({
			delete_home_page_copies: {
				approvalRequestId: "66666666-6666-4666-8666-666666666666",
				executorId: "runner",
			},
		}),
	};
	const run = async () =>
		(
			await deleteHomePageCopies({
				context: { env } as unknown as BaseContext,
				organizationId: "org",
				deadline: Date.now() + 30_000,
				now: new Date(),
			})
		).rows[0]!;
	return { run, live, saved, drops, faults };
}

it("saves the approved rows first, deletes in the next call, and can be repeated", async () => {
	const { run, saved, drops, faults } = installation({ a: 1, b: 10, c: 195 });
	expect(await run()).toMatchObject({ step: "backup", rowsBackedUp: 206 });
	expect(drops).toEqual([]);
	const backup = JSON.parse([...saved.values()][0]!);
	expect(backup.stores[1]).toMatchObject({
		objectId: "b",
		bookmark: "b-point",
		rows: rows(10),
	});

	faults.failDrop = "b";
	expect(await run()).toMatchObject({ storesFailed: 1, rowsLeft: 10 });
	faults.failDrop = undefined;
	expect(await run()).toMatchObject({ rowsBefore: 10, rowsLeft: 0 });
	expect(await run()).toMatchObject({ rowsBefore: 0, storesLeft: 0 });
	expect(drops).toEqual(["a", "c", "b"]);
});

it("saves and deletes nothing when the totals are not the approved ones", async () => {
	const { run, saved, drops } = installation({ a: 1, b: 10, c: 196 });
	await expect(run()).rejects.toThrow("nothing deleted");
	expect(saved.size).toBe(0);
	expect(drops).toEqual([]);
});

it("deletes nothing when a store changed, is new or cannot be read", async () => {
	const { run, live, drops, faults } = installation({ a: 1, b: 10, c: 195 });
	await run();
	live.set("empty-7", rows(1));
	await expect(run()).rejects.toThrow("differ from the backup");
	live.delete("empty-7");
	live.set("a", [{ ...rows(1)[0]!, payload: "{}" }]);
	await expect(run()).rejects.toThrow("differ from the backup");
	live.set("a", rows(1));
	faults.unreadable = "empty-320";
	await expect(run()).rejects.toThrow("could not be read");
	expect(drops).toEqual([]);
});
