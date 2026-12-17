import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { WorkspaceChangeEvent } from "@tedix/api-contract/schemas/workspace-feed";
import { FeedOwnerStore } from "./feed-owner-store";
import type { WorkspaceStorage } from "./runtime";

function storage(db = new Database(":memory:")): WorkspaceStorage {
	return {
		exec: <T>(sql: string, ...params: unknown[]) =>
			db.prepare(sql).all(...(params as never[])) as T[],
		run: (sql, ...params) => void db.prepare(sql).run(...(params as never[])),
		get: () => undefined,
		put: () => {},
		delete: () => {},
	};
}

function output(
	seq: number,
	id: string,
	revision: number,
	summary: WorkspaceChangeEvent["summary"] = {},
): WorkspaceChangeEvent {
	return {
		workspaceId: "ws",
		organizationId: "org",
		kind: "output",
		id,
		revision,
		actor: { kind: "user", id: "u" },
		changeRecordId: `${id}-r${revision}`,
		at: `2026-11-30T10:00:0${seq}.000Z`,
		seq,
		summary: { title: id, outputKind: "document", ...summary },
	};
}

describe("workspace feed owner store", () => {
	test("replay after restore and resume from a cursor reach the same index", () => {
		const ledger = [
			output(1, "a", 1, { excerpt: "Budget Plan" }),
			output(2, "b", 1),
			output(3, "a", 2, { excerpt: "Budget Plan v2" }),
			// Rename keeps the excerpt the earlier revision indexed.
			output(4, "b", 1, { title: "b renamed" }),
		];
		const whole = new FeedOwnerStore(storage());
		whole.apply(ledger);
		const resumed = new FeedOwnerStore(storage());
		resumed.apply(ledger.slice(0, 2));
		expect(resumed.cursor()).toBe(2);
		resumed.apply(ledger);
		expect(resumed.currentOutputs()).toEqual(whole.currentOutputs());
		expect(
			whole.currentOutputs().map((row) => [row.outputId, row.revision]),
		).toEqual([
			["b", 1],
			["a", 2],
		]);
		expect(whole.currentOutputs()[1]?.searchText).toBe("budget plan v2");
		expect(whole.currentOutputs()[0]?.title).toBe("b renamed");
	});

	test("duplicates change nothing and a gap waits for its predecessor", () => {
		const store = new FeedOwnerStore(storage());
		const first = store.apply([output(1, "a", 1)]);
		expect(first.outcomes.get(1)).toBe("applied");
		const next = store.apply([output(1, "a", 1), output(3, "c", 1)]);
		expect([next.outcomes.get(1), next.outcomes.get(3)]).toEqual([
			"duplicate",
			"gap",
		]);
		expect(store.cursor()).toBe(1);
		expect(store.currentOutputs().map((row) => row.outputId)).toEqual(["a"]);
	});

	test("an older revision arriving late does not take over as current", () => {
		const store = new FeedOwnerStore(storage());
		store.apply([output(1, "a", 2), output(2, "a", 1)]);
		expect(store.currentOutputs().map((row) => row.revision)).toEqual([2]);
	});

	test("bounds non-finite limits and compares the same window of a larger index", () => {
		const store = new FeedOwnerStore(storage());
		const ledger = Array.from({ length: 600 }, (_, index) => {
			const seq = index + 1;
			return {
				...output(seq, `output-${seq}`, 1),
				at: new Date(Date.UTC(2026, 10, 30, 10, 0, seq)).toISOString(),
			};
		});
		store.apply(ledger);
		const coreRows = ledger
			.map((event) => ({
				outputId: event.id,
				revision: event.revision,
				revisionId: event.changeRecordId,
				outputKind: "document" as const,
				title: event.id,
				status: "active" as const,
				searchText: "",
				updatedAt: event.at,
			}))
			.reverse();

		expect(store.currentOutputs(Number.NaN)).toEqual(coreRows.slice(0, 500));
		expect(store.currentOutputs(2.9)).toEqual(coreRows.slice(0, 2));
		expect(store.readout(0, 600, coreRows)).toMatchObject({
			parity: true,
			differences: [],
		});
		expect(store.readout(0, 600, coreRows.slice(0, 499))).toMatchObject({
			parity: false,
			differences: ["output-101"],
		});
	});
});
