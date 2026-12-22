import assert from "node:assert/strict";

import { publishComputerWorkspaceSnapshot } from "./computer-workspace-snapshot";
import { WORKSPACE_SNAPSHOT_MAX_FILES } from "./workspace-snapshot";

type SnapshotInput = Parameters<typeof publishComputerWorkspaceSnapshot>[0];
function computer(
	files: Map<string, string | null | Error>,
	key = "a",
): SnapshotInput["computer"] {
	// The production collector is exercised unchanged; this fixture supplies
	// directory/read operations without pulling unrelated workspace methods in.
	return {
		scope: { kind: "conversation", key },
		snapshotPrefix: `workspace/${key}/`,
		workspace: {
			async readDir() {
				return [...files.keys()].map((name) => ({
					name,
					type: "file",
					size: 0,
					mtime: 0,
				}));
			},
			async readFile(path: string) {
				const value = files.get(path);
				if (value instanceof Error) throw value;
				return value ?? null;
			},
		} as unknown as SnapshotInput["computer"]["workspace"],
	};
}
let active = true;
const acknowledgedCommit = "a".repeat(40);
const commits: Array<Parameters<SnapshotInput["commit"]>[0]> = [];
const commit: SnapshotInput["commit"] = async (snapshot) => {
	if (!active) throw new Error("original snapshot operation held");
	commits.push(snapshot);
	return {
		commitOid: acknowledgedCommit,
		pushedRefs: { "refs/heads/main": { ok: true, error: "" } },
		acknowledgedRef: "refs/heads/main" as const,
		fileCount: snapshot.files.length,
		writtenCount: snapshot.files.length,
		removedCount: 0,
	};
};
await publishComputerWorkspaceSnapshot({
	computer: computer(new Map()),
	commit,
});
assert.equal(commits[0]?.prefix, "workspace/a/");
assert.deepEqual(
	commits[0]?.files,
	[],
	"a truly empty workspace must still replace its snapshot prefix",
);
for (const [label, files] of [
	[
		"unreadable",
		new Map<string, string | null | Error>([
			["missing.md", new Error("storage failure")],
		]),
	],
	["missing", new Map<string, string | null | Error>([["missing.md", null]])],
	[
		"partial",
		new Map<string, string | null | Error>(
			Array.from({ length: WORKSPACE_SNAPSHOT_MAX_FILES + 1 }, (_, i) => [
				`file-${i}`,
				"small",
			]),
		),
	],
] as const) {
	const count = commits.length;
	const result = await publishComputerWorkspaceSnapshot({
		computer: computer(files),
		commit,
	});
	assert.equal(
		(result as { error: string }).error,
		"workspace_snapshot_incomplete",
		label,
	);
	assert.equal(
		commits.length,
		count,
		`${label} collection must not erase a complete published snapshot`,
	);
}
// Revocation while collection is awaited must stop the original commit effect.
{
	const scoped = computer(new Map([["notes.md", "held replacement"]]));
	const originalRead = scoped.workspace.readFile.bind(scoped.workspace);
	scoped.workspace.readFile = async (path) => {
		const result = await originalRead(path);
		active = false;
		return result;
	};
	const count = commits.length;
	const denied = (await publishComputerWorkspaceSnapshot({
		computer: scoped,
		commit,
	})) as { ok: boolean; error: string };
	assert.equal(denied.ok, false);
	assert.match(denied.error, /original snapshot operation held/);
	assert.equal(commits.length, count);
	active = true;
	const acknowledged = (await publishComputerWorkspaceSnapshot({
		computer: computer(new Map([["notes.md", "acknowledged original"]]), "b"),
		commit: async (snapshot) => {
			const receipt = await commit(snapshot);
			active = false;
			return receipt;
		},
	})) as { ok: boolean; commitOid: string };
	assert.equal(acknowledged.ok, true);
	assert.equal(acknowledged.commitOid, acknowledgedCommit);
	assert.equal(commits[count]?.prefix, "workspace/b/");
	assert.deepEqual(commits[count]?.files, [
		{ path: "workspace/b/notes.md", content: "acknowledged original" },
	]);
	active = true;
}
const brokenDirectory = computer(new Map());
brokenDirectory.workspace.readDir = async () => {
	throw new Error("directory unavailable");
};
const before = commits.length;
const unavailable = (await publishComputerWorkspaceSnapshot({
	computer: brokenDirectory,
	commit,
})) as { error: string };
assert.equal(unavailable.error, "workspace_snapshot_incomplete");
assert.equal(commits.length, before);
