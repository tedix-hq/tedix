import { expect, test } from "vite-plus/test";
import { InMemoryMemoryAdapter } from "./in-memory";
import { exportMemory, importMemory } from "./memory-transfer";
import type { MemoryRevision } from "./types";

const provenance = {
	actor: { id: "agent", kind: "agent" },
	source: { surface: "test" },
};

test("refuses corrupt bundles before writing any revision", async () => {
	const source = new InMemoryMemoryAdapter();
	await source.write({ key: "key", value: "first", provenance });
	await source.write({ key: "key", value: "second", provenance });
	const rows: MemoryRevision[] = (await exportMemory(source))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const tampered = [rows[0], { ...rows[1], value: "tampered" }];
	const destination = new InMemoryMemoryAdapter();
	await expect(
		importMemory(
			destination,
			tampered.map((row) => JSON.stringify(row)).join("\n"),
			"source-store",
		),
	).rejects.toThrow();
	expect(await destination.list()).toEqual([]);
});
