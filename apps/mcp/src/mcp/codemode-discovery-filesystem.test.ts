import { describe, expect, it } from "vite-plus/test";
import { buildFilesystemTools } from "./codemode-discovery-filesystem";
import type { Catalog } from "./codemode-mounted-catalog";

const catalog = {
	work: {
		list_work_items: {
			callable: "work.list_work_items",
			description: "List work items.\nMore detail.",
		},
	},
} as unknown as Catalog;

const { ls } = buildFilesystemTools(catalog, ["work"], {} as never);

function documentedKeys() {
	const text = ls.description;
	const envelope = text.match(
		/Returns \{ ([^[]*?), entries: \[\{ ([^}]*) \}\], (\w+) \}/,
	);
	if (!envelope) throw new Error("ls description lost its Returns shape");
	const split = (list: string) =>
		list.split(",").map((key) => key.trim().replace(/\?$/, "").split(":")[0]!);
	return {
		envelope: [...split(envelope[1]!), "entries", envelope[3]!],
		entry: split(envelope[2]!),
	};
}

describe("discover.ls", () => {
	it("rejects an inherited namespace", async () => {
		await expect(ls.execute("constructor")).rejects.toThrow(
			'Unknown namespace "constructor"',
		);
	});

	it("returns exactly the keys its description documents", async () => {
		const documented = documentedKeys();
		const root = await ls.execute("");
		const nested = await ls.execute("work");

		for (const result of [root, nested]) {
			expect(Object.keys(result).sort()).toEqual(
				[...documented.envelope].sort(),
			);
		}
		const entryKeys = new Set(
			[...root.entries, ...nested.entries].flatMap(Object.keys),
		);
		expect(entryKeys).toEqual(new Set(documented.entry));
		expect(entryKeys).not.toContain("authorized");
	});
});
