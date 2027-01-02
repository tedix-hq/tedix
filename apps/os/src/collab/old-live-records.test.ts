import { documentHash } from "@tedix/document-model/old-copy-hash";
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

const paragraph = (text: string) => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});

/** A `doc:` copy holding "one", with one step that adds to it. */
const unsavedDoc = {
	"doc:d:meta": { version: 2, savedVersion: 1, baseVersion: 1, baseParts: 1 },
	"doc:d:base:0": JSON.stringify([paragraph("one")]),
	"doc:d:s:000000000001:0": JSON.stringify({
		version: 1,
		steps: [
			{
				k: "k",
				s: {
					stepType: "replace",
					from: 4,
					to: 4,
					slice: { content: [{ type: "text", text: " two" }] },
				},
			},
		],
	}),
};

const unsavedLive = {
	"live:u:meta": { seq: 2, savedSeq: 1 },
	"live:u:order": ["x"],
	"live:u:b:x": { node: paragraph("kept") },
};

describe("old live records", () => {
	it("keeps unsaved and meta-less copies and finishes", async () => {
		const many = Object.fromEntries(
			Array.from({ length: 200 }, (_, i) => [`doc:a:s:000000000${i}:0`, "x"]),
		);
		const survivors = {
			...unsavedLive,
			...unsavedDoc,
			"doc:nometa:base:0": "[]",
			"live:nonumbers:meta": {},
			"copy:a:meta": {},
			"ot:base": {},
		};
		const { stored, storage } = memory({
			...survivors,
			...many,
			"doc:a:meta": { version: 2, savedVersion: 2 },
			"live:s:meta": { seq: 3, savedSeq: 3 },
			"live:u:r:1": {},
		});
		expect(await oldLiveRecords(storage, {})).toMatchObject({
			recoveryRecords: 1,
			oldCopies: 6,
			savedCopies: 2,
			unsavedOldCopies: 2,
			unreadableCopies: 2,
			deletedKeys: 0,
		});
		let calls = 0;
		while ((await oldLiveRecords(storage, { delete: true })).more) calls++;
		expect(calls).toBeLessThan(3);
		expect([...stored.keys()].sort()).toEqual(Object.keys(survivors).sort());
	});

	it("deletes an unsaved copy only for the hash of what it holds", async () => {
		const { stored, storage } = memory({ ...unsavedLive, ...unsavedDoc });
		const { unsaved } = await oldLiveRecords(storage, {});
		const hashes = Object.fromEntries(
			unsaved.map(({ outputId, hash }) => [outputId, hash]),
		);
		expect(hashes.u).toBe(await documentHash([paragraph("kept")]));
		expect(hashes.d).toBe(await documentHash([paragraph("one two")]));
		const done = await oldLiveRecords(storage, {
			delete: true,
			identical: { d: [hashes.d!], u: [hashes.d!] },
		});
		expect(done.deletedUnsavedCopies).toBe(1);
		expect([...stored.keys()].sort()).toEqual(Object.keys(unsavedLive).sort());
	});

	it("has no hash for a body the schema cannot hold completely", async () => {
		expect(
			await documentHash([{ ...paragraph("a"), attrs: { gone: 1 } }]),
		).toBeNull();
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
