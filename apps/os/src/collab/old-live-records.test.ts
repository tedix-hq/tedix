import { describe, expect, it } from "vite-plus/test";
import { type OldRecordStorage, oldLiveRecords } from "./old-live-records";

function memory(entries: Record<string, unknown>) {
	const stored = new Map(Object.entries(entries));
	const storage: OldRecordStorage = {
		async list({ prefix, startAfter, limit }) {
			return new Map(
				[...stored]
					.filter(
						([key]) =>
							key.startsWith(prefix) && (!startAfter || key > startAfter),
					)
					.sort(([a], [b]) => (a < b ? -1 : 1))
					.slice(0, limit),
			);
		},
		async delete(keys) {
			return keys.filter((key) => stored.delete(key)).length;
		},
	};
	return { stored, storage };
}

const kept = {
	"copy:a:meta": {},
	"copy:a:s:000000000001:0": "x",
	"ot:base": {},
};

describe("old live records", () => {
	it("removes only the old keys of the chosen files, in batches", async () => {
		const many = Object.fromEntries(
			Array.from({ length: 200 }, (_, i) => [`doc:a:s:000000000${i}:0`, "x"]),
		);
		const { stored, storage } = memory({
			...kept,
			...many,
			"live:a:meta": { seq: 3, savedSeq: 2 },
			"live:a:order": [],
			"live:a:r:1": {},
			"doc:b:meta": { version: 2, savedVersion: 2 },
		});
		expect(await oldLiveRecords(storage, {})).toMatchObject({
			recoveryRecords: 1,
			oldCopies: 3,
			oldCopyKeys: 203,
			unsavedOldCopies: 1,
			deletedKeys: 0,
		});
		const only = { delete: true, outputIds: ["a"] };
		expect((await oldLiveRecords(storage, only)).more).toBe(true);
		expect((await oldLiveRecords(storage, only)).more).toBe(false);
		expect([...stored.keys()].sort()).toEqual(
			[...Object.keys(kept), "doc:b:meta"].sort(),
		);
	});

	it("removes nothing from a room with a key it does not know", async () => {
		const { stored, storage } = memory({
			"live:a:r:1": {},
			"live:a:new": {},
		});
		expect(await oldLiveRecords(storage, { delete: true })).toMatchObject({
			otherKeys: 1,
			deletedKeys: 0,
		});
		expect(stored.size).toBe(2);
	});
});
