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
	notes: {
		get_note: { callable: "notes.get_note", description: "Get a note." },
		put_note: { callable: "notes.put_note", description: "Put a note." },
	},
} as unknown as Catalog;

const { ls } = buildFilesystemTools(catalog, ["work", "notes"], {} as never);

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
	it.each(["constructor", "toString"])(
		"rejects the inherited namespace %s",
		async (namespace) => {
			await expect(ls.execute(namespace)).rejects.toThrow(
				`Unknown namespace "${namespace}". Nearest namespaces:`,
			);
		},
	);

	it("returns exactly the keys its description documents", async () => {
		const documented = documentedKeys();
		const root = (await ls.execute("")) as Record<string, unknown> & {
			entries: Array<Record<string, unknown>>;
		};
		const nested = (await ls.execute("work")) as typeof root;

		for (const result of [root, nested]) {
			expect(Object.keys(result).sort()).toEqual(
				[...documented.envelope].sort(),
			);
		}
		const entryKeys = new Set<string>();
		for (const entry of [...root.entries, ...nested.entries]) {
			for (const key of Object.keys(entry)) {
				expect(documented.entry).toContain(key);
				entryKeys.add(key);
			}
		}
		for (const key of documented.entry) expect(entryKeys).toContain(key);
		expect(entryKeys).not.toContain("authorized");
	});
});
