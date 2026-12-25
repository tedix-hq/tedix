import "../test/mocked-core-store";
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";

import { commitPrefixSnapshot } from "./artifacts-git";

import type { WorkspaceVfsStorage } from "./computer-workspace-vfs";
const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
mock.module("cloudflare:workers", () => ({
	DurableObject: class {},
	WorkerEntrypoint: class {},
	RpcTarget: class {},
	tracing: {},
	exports: {},
	env: {},
}));
mock.module("cloudflare:email", () => ({ EmailMessage: class {} }));
const { tediDo } = await import("../test/tedi-do");
const { ScopedComputerWorkspace } = await import("./computer-workspace-scope");
const { createTediWorkspaceVfs } = await import("./computer-workspace-vfs");
const { adaptVfsToWorkspaceFs } = await import("./workspace-fs");
const { collectWorkspaceSnapshotFiles } = await import("./workspace-snapshot");

function makeStorage(): WorkspaceVfsStorage {
	const db = new Database(":memory:");
	return {
		sql: {
			exec: (query: string, ...bindings: unknown[]) => {
				let rows: Record<string, unknown>[] = [];
				try {
					rows =
						(db.query(query).all(...(bindings as never[])) as Record<
							string,
							unknown
						>[]) ?? [];
				} catch (err) {
					if (bindings.length === 0) db.run(query);
					else throw err;
				}
				const snapshot = rows;
				return {
					toArray: () => snapshot,
					one: () => snapshot[0],
					raw: () => snapshot.map((r) => Object.values(r)),
					[Symbol.iterator]() {
						return snapshot[Symbol.iterator]();
					},
				};
			},
		},
		transactionSync<T>(closure: () => T): T {
			return db.transaction(closure)();
		},
	} as unknown as WorkspaceVfsStorage;
}

const ws = createTediWorkspaceVfs(makeStorage());
const fs = adaptVfsToWorkspaceFs(ws);

await fs.mkdir("", { recursive: true });
await fs.writeFile("NOTES.md", "top-level note");
await fs.writeFile("plans/q3.md", "quarter plan");
await fs.writeFile("repo/tedix/src/index.ts", "// cloned repo — excluded");
await fs.writeFile("big.txt", "x".repeat(500));

assert.deepEqual(
	await collectWorkspaceSnapshotFiles(fs, { maxFileChars: 400 }),
	{
		files: [
			{ path: "NOTES.md", content: "top-level note" },
			{ path: "plans/q3.md", content: "quarter plan" },
		],
		skipped: [{ path: "big.txt", reason: "too-large" }],
		truncated: false,
	},
);

const capped = await collectWorkspaceSnapshotFiles(fs, { maxFiles: 1 });
assert.equal(capped.truncated, true, "maxFiles cap flags truncated");
assert.equal(capped.files.length, 1, "cap bounds the file set");

// A failed read uses up a directory slot without stopping admitted siblings.
{
	const reads: string[] = [];
	const fakeFs = {
		async readDir(dir = "") {
			reads.push(dir);
			if (dir === "a") throw new Error("directory unavailable");
			const entries: Array<[string, "directory" | "file"]> =
				dir === ""
					? [
							["c", "directory"],
							["b", "directory"],
							["a", "directory"],
							["root.md", "file"],
						]
					: [["note.md", "file"]];
			return entries.map(([name, type]) => ({
				path: dir ? `${dir}/${name}` : name,
				name,
				type,
				mimeType: "text/plain",
				size: 0,
				createdAt: 0,
				updatedAt: 0,
			}));
		},
		async readFile(path: string) {
			return path;
		},
	};
	assert.deepEqual(
		await collectWorkspaceSnapshotFiles(fakeFs, { maxDirectories: 3 }),
		{
			files: [
				{ path: "root.md", content: "root.md" },
				{ path: "b/note.md", content: "b/note.md" },
			],
			skipped: [{ path: "a", reason: "unreadable" }],
			truncated: true,
		},
	);
	assert.deepEqual(reads, ["", "a", "b"]);
}

// Reject files outside the snapshot prefix before admission or any write.
let rejectedPrefixGateCalls = 0;
await assert.rejects(
	commitPrefixSnapshot({
		assertReady: async () => {
			rejectedPrefixGateCalls++;
		},
		artifacts: {} as never,
		accountId: "account",
		namespace: "ns",
		tediId: "tedi-1",
		slug: "acme",
		prefix: "workspace/scope-1/",
		files: [{ path: "memory/MEMORY.md", content: "x" }],
		message: "m",
	}),
	/snapshot file escapes its prefix/,
);

assert.equal(
	rejectedPrefixGateCalls,
	0,
	"invalid prefix cannot admit or issue an artifact effect",
);

// Publish through the native tool into the originating scope, behind the daily-log writer.
{
	const committed: Array<{ prefix: string; paths: string[] }> = [];
	const artifactsGit = await import("./artifacts-git");
	mock.module("./artifacts-git", () => ({
		...artifactsGit,
		async commitPrefixSnapshot(
			args: Parameters<typeof commitPrefixSnapshot>[0],
		) {
			await args.assertReady();
			committed.push({
				prefix: args.prefix,
				paths: args.files.map((file) => file.path),
			});
			return {
				commitOid: "a".repeat(40),
				pushedRefs: { "refs/heads/main": { ok: true, error: "" } },
				acknowledgedRef: "refs/heads/main" as const,
				fileCount: args.files.length,
				writtenCount: args.files.length,
				removedCount: 0,
			};
		},
	}));
	const computer = new ScopedComputerWorkspace(
		{
			idFromName: () => ({ toString: () => "scope-id" }),
			get: () => ({}),
		} as unknown as ConstructorParameters<typeof ScopedComputerWorkspace>[0],
		{},
		{ kind: "conversation", key: "main" },
		"owner",
		async () => "tedi-1",
	);
	Object.assign(computer, { workspace: fs, tools: () => ({}) });
	const gitScopes: unknown[] = [];
	const agent = tediDo({
		env: { ARTIFACTS: {}, CF_ACCOUNT_ID: "account" },
		state: { tediId: "tedi-1", slug: "acme" },
		async ensureIdentity() {},
		computerWorkspace: () => computer,
		computerEnvironment: () => ({}),
		async repoCloneTool(_input: unknown, bound: unknown) {
			gitScopes.push(bound);
			return { ok: true };
		},
		async gitCliTool(_input: unknown, bound: unknown) {
			gitScopes.push(bound);
			return { ok: true };
		},
	});
	const options = { toolCallId: "t", messages: [] };
	const toolsFor = (runId: string) =>
		agent.workspaceAiTools(computer.scope, { runId }) as Record<
			string,
			{ execute: (input: unknown, options: unknown) => Promise<unknown> }
		>;
	const tools = toolsFor("snapshot");
	await tools.clone_repo!.execute(
		{ url: "https://github.com/acme/app" },
		options,
	);
	await tools.run_git!.execute({ args: ["status"] }, options);
	assert.deepEqual(gitScopes, [computer, computer]);

	async function holdNextSnapshot(runId: string) {
		await agent.runtimeAdmission().beginAcceptedTurn({
			runId,
			sessionKey: "main",
			principalId: agent.state.tediId,
			input: { kind: "snapshot", scope: "main" },
			expectedGeneration: 1,
		});
		let release!: () => void;
		agent.dailyLogWriteLock = new Promise<void>((resolve) => {
			release = resolve;
		});
		return {
			release,
			result: toolsFor(runId).workspace_snapshot!.execute({}, options),
		};
	}
	const snapshot = await holdNextSnapshot("snapshot");
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(committed, [], "waits for the in-flight daily-log write");
	snapshot.release();
	assert.equal(((await snapshot.result) as { ok: boolean }).ok, true);
	assert.deepEqual(committed, [
		{
			prefix: "workspace/scope-id/",
			paths: [
				"workspace/scope-id/big.txt",
				"workspace/scope-id/NOTES.md",
				"workspace/scope-id/plans/q3.md",
			],
		},
	]);
	const pending = await holdNextSnapshot("held-snapshot");
	await new Promise((resolve) => setTimeout(resolve, 5));
	await agent.ctx.storage.put("wfcancel:held-snapshot", true);
	pending.release();
	const rejected = (await pending.result) as { error: string };
	assert.match(rejected.error, /canceled/);
	assert.equal(
		committed.length,
		1,
		"revocation during mutex await prevents the actual commit boundary",
	);
}
