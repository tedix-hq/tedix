import assert from "node:assert/strict";
import { countRepositoryPage } from "./repository-billing-reads";

const quote = "get_org_usage returned 4177 credits.";
const saves: [string, { path: string; content: string }[]][] = [];
const count = (
	description: string | null,
	content: string,
	save: () => Promise<void> = async () => {},
) =>
	countRepositoryPage(
		{
			list: async () => ({
				repos: [{ name: "r", description, readOnly: false, lastPushAt: null }],
				total: 2,
				cursor: "2",
			}),
		} as unknown as Artifacts,
		undefined,
		{
			read: async () => [
				{ path: "MEMORY.md", content: `Keep this.\n${content}` },
				{ path: "TOOLS.md", content: "Call get_org_usage for spend." },
				{ path: "notes.md", content: "Nothing here." },
			],
			save: async (name, files) => {
				await save();
				saves.push([name, files]);
			},
		},
	);

const agent = "Tedix operating text state for a";
const found = {
	repositories: 1,
	files: 3,
	rows: 2,
	quoting: 1,
	skipped: 0,
	next: "2",
};
assert.deepEqual(await count(agent, quote), {
	...found,
	cleaned: 1,
	failed: 0,
});
assert.equal(saves.length, 1);
assert.equal(saves[0]![1].length, 1, "only the quoting file is saved again");
assert.match(saves[0]![1][0]!.content, /^Keep this\.\n.*\[see \/usage\]/);
assert.ok(!saves[0]![1][0]!.content.includes("4177"));

assert.deepEqual(
	await count("A website theme", quote),
	{ ...found, cleaned: 0, failed: 0 },
	"a repository of something else is counted, not changed",
);
assert.deepEqual(
	await count(agent, quote, async () => {
		throw new Error("not a fast-forward");
	}),
	{ ...found, cleaned: 0, failed: 1 },
	"a save that loses to the agent's own leaves the count open",
);
assert.equal(saves.length, 1);
