import { type SQL } from "drizzle-orm";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	boundGitCliOutput,
	GIT_CLI_LOG_MAX_COUNT,
	GIT_CLI_OUTPUT_MAX_BYTES,
	validateGitCliArgs,
} from "./computer-git-policy";
/**
 * Behavioral coverage for the DO-SQLite VFS workspace adapter
 * (src/workspace-fs.ts). Runs the REAL `@cloudflare/computer`
 * VFS over an in-memory SQLite storage. The fixture adapts Cloudflare
 * Computer's MIT-licensed SQLite test storage from node:sqlite to bun:sqlite;
 * anything that works here works on the DO SQL surface, which is a subset.
 *
 * Also pins the run_git argv gate and the clone_repo core (mocked
 * clone dep: URL shape, Basic auth header, token redaction).
 *
 * Run: `bun run src/workspace-fs.test.ts`.
 */

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { encryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import {
	probeRepoCheckoutKb,
	REPO_CLONE_MAX_CHECKOUT_KB,
} from "./repo-checkout-budget";
import { runRepoClone, type RepoCloneDeps } from "./repo-clone";
import {
	confineGitCwd,
	REPO_CLONE_VFS_DIR,
	replaceRepoFallbackSnapshot,
} from "./repo-workspace";
import {
	createTediWorkspaceVfs,
	type WorkspaceVfsStorage,
} from "./computer-workspace-vfs";
import {
	WORKSPACE_FILE_READ_MAX_BYTES,
	adaptVfsToWorkspaceFs,
	writeReversibleWorkspaceFile,
	restoreWorkspaceFile,
} from "./workspace-fs";
import { toVfsPath, WorkspacePathError } from "./workspace-paths";
import { withTimeout } from "./with-timeout";
import { getTediWorkspaceClient } from "../test/workspace-client";

// ── In-memory DO-storage fixture (bun:sqlite port) ──────────────────

function toSQLiteValue(
	value: unknown,
): string | number | bigint | null | Uint8Array {
	if (value === undefined || value === null) return null;
	if (typeof value === "boolean") return value ? 1 : 0;
	if (value instanceof Uint8Array) return value;
	if (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "bigint"
	) {
		return value;
	}
	throw new TypeError(`cannot bind value of type ${typeof value}`);
}

function makeStorage(): WorkspaceVfsStorage {
	const db = new Database(":memory:");
	return {
		sql: {
			exec: (query: string, ...bindings: unknown[]) => {
				let rows: Record<string, unknown>[] = [];
				try {
					rows =
						(db
							.query(query)
							.all(...(bindings.map(toSQLiteValue) as never[])) as Record<
							string,
							unknown
						>[]) ?? [];
				} catch (err) {
					// Multi-statement DDL (schema init) can't prepare(); run it raw.
					if (bindings.length === 0) {
						db.run(query);
					} else {
						throw err;
					}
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
			db.run("BEGIN");
			try {
				const result = closure();
				db.run("COMMIT");
				return result;
			} catch (error) {
				db.run("ROLLBACK");
				throw error;
			}
		},
	} as unknown as WorkspaceVfsStorage;
}

// ── Adapter behavior over the real VFS ──────────────────────────────

const workspaceClient = await getTediWorkspaceClient(
	createTediWorkspaceVfs(makeStorage()),
);
const ws = adaptVfsToWorkspaceFs(workspaceClient);

// Missing reads return null under the workspace file contract.
assert.equal(await ws.readFile("repo/missing.ts"), null);
assert.equal(await ws.readFileBytes("repo/missing.bin"), null);
assert.equal(await ws.stat("repo/missing.ts"), null);
assert.equal(await ws.exists("repo/missing.ts"), false);

// Relative-path write/read roundtrip with implicit parent creation.
await ws.writeFile("repo/src/a.ts", "export const a = 1;\n");
assert.equal(await ws.readFile("repo/src/a.ts"), "export const a = 1;\n");

// Bytes roundtrip (git object shape — binary-safe).
const bytes = new Uint8Array([0, 1, 2, 250, 255]);
await ws.writeFileBytes("repo/.git/objects/blob", bytes);
assert.deepEqual(await ws.readFileBytes("repo/.git/objects/blob"), bytes);

// Chunked writes preserve binary bytes through the exact buffered read limit.
const largeChunk = new Uint8Array(64 * 1024).fill(255);
let streamChunks = 0;
await ws.writeFileStream(
	"repo/large.bin",
	new ReadableStream<Uint8Array>({
		pull(controller) {
			if (streamChunks++ === WORKSPACE_FILE_READ_MAX_BYTES / largeChunk.length)
				controller.close();
			else controller.enqueue(largeChunk);
		},
	}),
);
assert.equal(
	(await ws.stat("repo/large.bin"))?.size,
	WORKSPACE_FILE_READ_MAX_BYTES,
);
const largeBytes = await ws.readFileBytes("repo/large.bin");
assert.equal(largeBytes?.byteLength, WORKSPACE_FILE_READ_MAX_BYTES);
assert.ok(largeBytes.every((byte) => byte === 255));

// Stop pulling at the first chunk that crosses the cap, before any write.
for (const operation of ["readFileBytes", "appendFile", "cp"] as const) {
	let pulls = 0;
	let cancelReason: unknown;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				pulls++;
				controller.enqueue(largeChunk);
			},
			cancel(reason) {
				cancelReason = reason;
				throw new Error("source cancellation failed");
			},
		},
		{ highWaterMark: 0 },
	);
	const adapter = adaptVfsToWorkspaceFs({
		fs: {
			readFile: async () => stream,
			writeFile: async () => assert.fail("oversized file must not be written"),
		},
	} as never);
	await assert.rejects(adapter[operation]("large.bin", "copy.bin"), {
		code: "EFBIG",
		message: /workspace file exceeds/,
	});
	assert.equal(pulls, WORKSPACE_FILE_READ_MAX_BYTES / largeChunk.length + 1);
	assert.ok(cancelReason instanceof Error);
	assert.equal(stream.locked, false);
}

// A failed read propagates the storage error and releases its stream lock.
{
	const failure = new Error("file storage unavailable");
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.error(failure);
		},
	});
	const adapter = adaptVfsToWorkspaceFs({
		fs: { readFile: async () => stream },
	} as never);
	await assert.rejects(
		adapter.readFileBytes("broken.bin"),
		(err) => err === failure,
	);
	assert.equal(stream.locked, false);
}

// A failed stream must leave the previous complete file intact.
await ws.writeFile("scratch/atomic.bin", "previous");
let failedStreamPulls = 0;
await assert.rejects(
	() =>
		ws.writeFileStream(
			"scratch/atomic.bin",
			new ReadableStream<Uint8Array>({
				pull(controller) {
					if (failedStreamPulls++ < 10) controller.enqueue(largeChunk);
					else controller.error(new Error("interrupted download"));
				},
			}),
		),
	/interrupted download/,
);
assert.equal(await ws.readFile("scratch/atomic.bin"), "previous");

// appendFile creates then extends.
await ws.appendFile("scratch/log.txt", "one\n");
await ws.appendFile("scratch/log.txt", "two\n");
assert.equal(await ws.readFile("scratch/log.txt"), "one\ntwo\n");

// stat/readDir return the relative-path convention (no /workspace leak).
const stat = await ws.stat("repo/src/a.ts");
assert.ok(stat && stat.type === "file" && stat.size > 0);
assert.equal(stat.path, "repo/src/a.ts");
const entries = await ws.readDir("repo/src");
assert.ok(entries.some((e) => e.name === "a.ts" && e.type === "file"));
assert.ok(entries.every((e) => !e.path.startsWith("/workspace")));

// Native directory pagination carries the metadata that stat exposes.
assert.equal(entries.find((entry) => entry.name === "a.ts")?.size, stat.size);
assert.equal(
	entries.find((entry) => entry.name === "a.ts")?.updatedAt,
	stat.updatedAt,
);
await ws.writeFile("repo/src/page.ts", "page");
assert.deepEqual(
	(await ws.readDir("repo/src", { offset: 1, limit: 1 })).map(
		(entry) => entry.name,
	),
	["page.ts"],
);
assert.deepEqual(await ws.readDir("repo/src", { offset: 2, limit: 1 }), []);
await ws.rm("repo/src/page.ts");

// A storage failure while creating a parent must propagate without attempting
// a write. The filesystem cannot safely infer readiness from a failed mkdir.
{
	const failure = new Error("directory storage unavailable");
	let writes = 0;
	const adapter = adaptVfsToWorkspaceFs({
		fs: {
			stat: async () => {
				throw Object.assign(new Error("missing"), { code: "ENOENT" });
			},
			mkdir: async () => {
				throw failure;
			},
			writeFile: async () => {
				writes++;
			},
		},
	} as never);
	await assert.rejects(
		adapter.writeFile("new/file.txt", "data"),
		(error) => error === failure,
	);
	assert.equal(writes, 0);
}

// ── Default glob exclusions ─────────────────────────────────────────
//
// The bound has to be real, not advisory: the noise a tedi workspace
// actually grows (a native clone's .git object store, and the
// node_modules / npm-global trees a workstation lease installs into the
// synced workspace) must not be walked or returned by default, while the
// tedi's own checkout stays fully visible.
await ws.writeFile("repo/.git/hooks/pre-commit.ts", "// hook\n");
await ws.writeFile("repo/node_modules/dep/index.ts", "// dep\n");
await ws.writeFile("npm-global/lib/tool.ts", "// tool\n");
const defaultPaths = (await ws.glob("**/*")).map((entry) => entry.path);
assert.ok(defaultPaths.includes("repo/src/a.ts"));
for (const root of ["repo/.git", "repo/node_modules", "npm-global"]) {
	assert.ok(
		!defaultPaths.some((path) => path === root || path.startsWith(`${root}/`)),
		root,
	);
}
{
	// An explicit empty set is a caller asking for the unfiltered walk — a
	// tool whose job is "find everything" must stay able to reach it.
	const paths = (await ws.glob("**/*.ts", { exclude: [] })).map((e) => e.path);
	assert.ok(paths.includes("repo/.git/hooks/pre-commit.ts"));
	assert.ok(paths.includes("repo/node_modules/dep/index.ts"));
	assert.ok(paths.includes("npm-global/lib/tool.ts"));
}
{
	// Overriding: a narrower set replaces the default rather than merging,
	// so an entry the caller drops really comes back.
	const paths = (
		await ws.glob("**/*.ts", { exclude: ["**/node_modules"] })
	).map((e) => e.path);
	assert.ok(paths.includes("repo/.git/hooks/pre-commit.ts"));
	assert.ok(!paths.includes("repo/node_modules/dep/index.ts"));
}

// Copy and remove a file, including a forced removal after it is gone.
await ws.cp("repo/src/a.ts", "repo/src/b.ts");
assert.equal(await ws.readFile("repo/src/b.ts"), "export const a = 1;\n");
await ws.rm("repo/src/b.ts");
assert.equal(await ws.readFile("repo/src/b.ts"), null);
await ws.rm("repo/src/b.ts", { force: true });

// Moves retain native inode/subtree/link identity; failed moves leave both sides intact.
await ws.writeFileBytes("moves/source/nested/data.bin", bytes);
const sourceInode = (await workspaceClient.fs.stat("/workspace/moves/source"))
	.inode;
await ws.mv("moves/source", "moves/destination");
assert.equal(await ws.stat("moves/source"), null);
assert.equal(
	(await workspaceClient.fs.stat("/workspace/moves/destination")).inode,
	sourceInode,
);
assert.deepEqual(
	await ws.readFileBytes("moves/destination/nested/data.bin"),
	bytes,
);

await ws.writeFile("moves/target.txt", "target bytes");
await workspaceClient.fs.symlink("target.txt", "/workspace/moves/link");
const linkInode = (await workspaceClient.fs.lstat("/workspace/moves/link"))
	.inode;
await ws.mv("moves/link", "moves/renamed-link");
assert.equal(await ws.lstat("moves/link"), null);
assert.equal(
	(await workspaceClient.fs.lstat("/workspace/moves/renamed-link")).inode,
	linkInode,
);
assert.equal(await ws.readlink("moves/renamed-link"), "target.txt");
assert.equal(await ws.readFile("moves/target.txt"), "target bytes");
assert.equal(await ws.readFile("moves/renamed-link"), "target bytes");

// Relative targets resolve from the link's parent and are stored as written.
await ws.symlink("../target.txt", "moves/nested/up-link");
assert.equal(await ws.readlink("moves/nested/up-link"), "../target.txt");
assert.equal(await ws.readFile("moves/nested/up-link"), "target bytes");
await ws.symlink("/moves/target.txt", "moves/rooted-link");
assert.equal(await ws.readlink("moves/rooted-link"), "moves/target.txt");
assert.equal(await ws.readFile("moves/rooted-link"), "target bytes");
for (const escape of ["../../outside.txt", "../../../outside/x", "/../x"])
	await assert.rejects(
		() => ws.symlink(escape, "moves/escape-link"),
		WorkspacePathError,
	);
assert.equal(await ws.lstat("moves/escape-link"), null);

await ws.writeFile("moves/replacement.txt", "replacement");
await ws.mv("moves/replacement.txt", "moves/target.txt");
assert.equal(await ws.readFile("moves/replacement.txt"), null);
assert.equal(await ws.readFile("moves/target.txt"), "replacement");
await ws.writeFile("moves/occupied/keep.txt", "keep");
await assert.rejects(() => ws.mv("moves/destination", "moves/occupied"), {
	code: "ENOTEMPTY",
});
assert.deepEqual(
	await ws.readFileBytes("moves/destination/nested/data.bin"),
	bytes,
);
assert.equal(await ws.readFile("moves/occupied/keep.txt"), "keep");
await assert.rejects(
	() => ws.mv("moves/destination", "moves/destination/nested/inside"),
	{ code: "EINVAL" },
);
assert.deepEqual(
	await ws.readFileBytes("moves/destination/nested/data.bin"),
	bytes,
);
await assert.rejects(
	() => ws.mv("moves/target.txt", "missing-parent/destination"),
	{ code: "ENOENT" },
);
assert.equal(await ws.readFile("moves/target.txt"), "replacement");
await assert.rejects(
	() => ws.mv("../outside", "moves/safe"),
	WorkspacePathError,
);
await assert.rejects(
	() => ws.mv("moves/target.txt", "../outside"),
	WorkspacePathError,
);
assert.equal(await ws.readFile("moves/target.txt"), "replacement");

const mounted = adaptVfsToWorkspaceFs(
	await getTediWorkspaceClient(
		createTediWorkspaceVfs(makeStorage(), { identityMount: async () => null }),
	),
);
await mounted.writeFile("source.txt", "preserve on failure");
await assert.rejects(() => mounted.mv("source.txt", ".r2/forbidden.txt"), {
	code: "EROFS",
});
assert.equal(await mounted.readFile("source.txt"), "preserve on failure");

// DurableCodeWorkspace extras: deleteFile + diffContent.
assert.equal(await ws.deleteFile("repo/src/a.ts"), true);
assert.equal(await ws.deleteFile("repo/src/a.ts"), false);
await ws.writeFile("repo/d.ts", "old\n");
const patch = await ws.diffContent("repo/d.ts", "new\n");
assert.ok(patch.includes("-old") && patch.includes("+new"));

// ── Path conventions + confinement ─────────────────────────────────
// Workspace tools describe paths as absolute, but those are logical
// workspace paths. They must root inside the VFS rather than being mistaken
// for already-materialized VFS paths.
assert.equal(toVfsPath("/etc/passwd"), "/workspace/etc/passwd");
assert.throws(
	() => toVfsPath("../secret"),
	WorkspacePathError,
	"relative parent-escape must be rejected",
);
assert.throws(
	() => toVfsPath("repo/../../etc/shadow"),
	WorkspacePathError,
	"nested escape must be rejected",
);
assert.throws(
	() => toVfsPath("/workspace/../etc/x"),
	WorkspacePathError,
	"absolute in-then-out escape must be rejected",
);
// In-root paths (including harmless internal `..`) are allowed and normalized.
assert.equal(toVfsPath("scratch/../repo/x"), "/workspace/repo/x");
assert.equal(toVfsPath("/workspace/repo/x"), "/workspace/repo/x");

// Behavioral: the confinement is enforced through the adapter surface
// (the same surface bash/codemode/git tools call) — an escaping write/read
// throws WorkspacePathError instead of touching anything outside /workspace.
await assert.rejects(
	() => ws.writeFile("../escape.txt", "nope"),
	WorkspacePathError,
	"adapter writeFile must reject an escaping path",
);
await assert.rejects(
	() => ws.readFile("/workspace/../etc/passwd"),
	WorkspacePathError,
	"adapter readFile must reject an explicit VFS-root escape",
);
// clone_repo's exact-file fallback is a replacement snapshot, not an overlay
// on prior repo/ contents. Stage the fetched file, then prove stale source and
// .git state are both removed while the requested file survives.
await ws.writeFile("repo/stale/turn-work.test.ts", "stale\n");
await ws.writeFile("repo/.git/config", "stale git\n");
await ws.writeFile("repo/src/fresh.ts", "fresh\n");
await replaceRepoFallbackSnapshot(ws, [
	{ path: "src/fresh.ts", bytes: 6 },
	{ path: "large.bin" },
]);
assert.equal(await ws.readFile("repo/src/fresh.ts"), "fresh\n");
assert.equal(
	(await ws.stat("repo/large.bin"))?.size,
	WORKSPACE_FILE_READ_MAX_BYTES,
);
assert.equal(await ws.readFile("repo/stale/turn-work.test.ts"), null);
assert.equal(await ws.readFile("repo/.git/config"), null);
await replaceRepoFallbackSnapshot(ws, []);
assert.equal(await ws.exists("repo"), false);

// ── run_git argv gate ───────────────────────────────────────────────

assert.deepEqual(validateGitCliArgs(["status"]), {
	ok: true,
	argv: ["status"],
});
assert.equal(validateGitCliArgs([]).ok, false);
assert.equal(validateGitCliArgs(["push", "origin"]).ok, false);
assert.equal(validateGitCliArgs(["fetch"]).ok, false);
assert.equal(validateGitCliArgs(["pull"]).ok, false);
assert.equal(validateGitCliArgs(["clone", "x"]).ok, false);
// Too-many-args is rejected.
assert.equal(
	validateGitCliArgs(Array.from({ length: 200 }, () => "x")).ok,
	false,
);

// ── run_git bounds: log default, cwd confinement, output cap ─────────
// A bare `git log` gets a --max-count injected; an explicit count is left alone.
assert.deepEqual(validateGitCliArgs(["log"]), {
	ok: true,
	argv: ["log", `--max-count=${GIT_CLI_LOG_MAX_COUNT}`],
});
const loggedExplicit = validateGitCliArgs(["log", "-n", "3"]);
assert.deepEqual(loggedExplicit, { ok: true, argv: ["log", "-n", "3"] });
const loggedShort = validateGitCliArgs(["log", "-5"]);
assert.deepEqual(loggedShort, { ok: true, argv: ["log", "-5"] });

// cwd confinement: default, in-root, and rejected escapes.
assert.deepEqual(confineGitCwd(undefined), {
	ok: true,
	cwd: REPO_CLONE_VFS_DIR,
});
assert.deepEqual(confineGitCwd("src"), {
	ok: true,
	cwd: `${REPO_CLONE_VFS_DIR}/src`,
});
assert.deepEqual(confineGitCwd("/workspace/repo/src"), {
	ok: true,
	cwd: `${REPO_CLONE_VFS_DIR}/src`,
});
assert.equal(confineGitCwd("../..").ok, false, "cwd climbing out is rejected");
assert.equal(
	confineGitCwd("/workspace/.r2").ok,
	false,
	"cwd into a sibling mount is rejected",
);
assert.equal(confineGitCwd("/etc").ok, false, "absolute escape is rejected");

// output cap: oversize stdout is truncated + flagged; small output untouched.
const bigOut = boundGitCliOutput({
	ok: true,
	exitCode: 0,
	stdout: "x".repeat(GIT_CLI_OUTPUT_MAX_BYTES + 100),
	stderr: "",
});
assert.ok(
	(bigOut.stdout as string).length < GIT_CLI_OUTPUT_MAX_BYTES + 100 &&
		(bigOut.stdout as string).includes("truncated"),
);
assert.equal(bigOut.outputTruncated, true);
const smallOut = boundGitCliOutput({ ok: true, exitCode: 0, stdout: "hi" });
assert.equal(smallOut.stdout, "hi");
assert.equal(smallOut.outputTruncated, undefined);

// ── clone_repo core (mocked clone dep) ──────────────────────────────

const MASTER_KEY = btoa(String.fromCharCode(...new Uint8Array(32))); // 32 zero bytes
const TEDI_ID = "t-1";
const TOKEN = "ghp_secrettoken123";
const encryptedPat = await encryptTediSecret(MASTER_KEY, TEDI_ID, TOKEN);
const db = {
	get: async <T>(query: SQL): Promise<T | null> => {
		const { sql } = new SQLiteDialect().sqlToQuery(query);
		return (
			sql.includes("repo_config")
				? {
						repo_config: JSON.stringify({
							repoUrl: "https://github.com/example/project",
							branch: "main",
						}),
					}
				: { encrypted_value: encryptedPat }
		) as T;
	},
} as unknown as DbQueryClient;

function treeResponse(kb: number, truncated = false): Response {
	return Response.json({
		tree: [{ path: "src/index.ts", type: "blob", size: kb * 1024 }],
		truncated,
	});
}

function treeFetch(kb: number): typeof fetch {
	return (async () => treeResponse(kb)) as typeof fetch;
}

const unexpectedClone: RepoCloneDeps["clone"] = async () => {
	assert.fail("unexpected native clone");
};
const cloneDeps: RepoCloneDeps = {
	db,
	masterKey: MASTER_KEY,
	clone: unexpectedClone,
	removeCloneDir: async () => {},
	fetchImpl: treeFetch(10),
};
const cloneInput = { tediId: TEDI_ID };
const sparseInput = { ...cloneInput, ref: "main", paths: ["packages/db"] };

assert.deepEqual(
	await runRepoClone({ ...cloneDeps, masterKey: undefined }, cloneInput),
	{ ok: false, error: "no_github_pat" },
);
assert.deepEqual(
	await runRepoClone(
		{
			...cloneDeps,
			fetchImpl: (() =>
				assert.fail("invalid ref reached fetch")) as typeof fetch,
		},
		{ ...cloneInput, ref: "../evil" },
	),
	{ ok: false, error: "invalid_ref" },
);

const cloneCalls: Parameters<RepoCloneDeps["clone"]>[0][] = [];
const okResult = await runRepoClone(
	{
		...cloneDeps,
		clone: async (options) => {
			cloneCalls.push(options);
		},
	},
	sparseInput,
);
assert.equal(okResult.ok, true);
assert.equal(okResult.gitAvailable, true);
assert.equal(okResult.snapshotIsolated, true);
assert.deepEqual(cloneCalls, [
	{
		dir: REPO_CLONE_VFS_DIR,
		url: "https://github.com/example/project.git",
		ref: "main",
		paths: ["packages/db"],
		singleBranch: true,
		depth: 1,
		headers: { Authorization: `Basic ${btoa(`x-access-token:${TOKEN}`)}` },
	},
]);

// A failed clone resets the partial tree and redacts the credential.
const cloneSteps: string[] = [];
const redactResult = await runRepoClone(
	{
		...cloneDeps,
		removeCloneDir: async () => {
			cloneSteps.push("reset");
		},
		clone: async () => {
			cloneSteps.push("clone");
			throw new Error(`fatal: auth failed for x-access-token:${TOKEN}`);
		},
	},
	cloneInput,
);
assert.deepEqual(cloneSteps, ["reset", "clone", "reset"]);
assert.equal(redactResult.ok, false);
assert.equal(redactResult.error, "clone_failed");
assert.ok(
	typeof redactResult.reason === "string" &&
		!redactResult.reason.includes(TOKEN),
	"the PAT must never leak into a clone error reason",
);

// ── The size probe measures the materialised checkout, not history ───
{
	const probeAuth = { owner: "tedix-hq", repo: "tedix", token: TOKEN };
	const urls: string[] = [];

	// Count the tip's blobs, ignoring non-blob entries and packed history.
	const measured = await probeRepoCheckoutKb(
		{ ...probeAuth, ref: "main" },
		(async (url: string) => {
			urls.push(String(url));
			return Response.json({
				size: REPO_CLONE_MAX_CHECKOUT_KB * 10,
				tree: [
					{ path: "a", type: "tree" },
					{ path: "a/b.ts", type: "blob", size: 2048 },
					{ path: "c.ts", type: "blob", size: 1024 },
					{ path: "sub", type: "commit" },
				],
				truncated: false,
			});
		}) as typeof fetch,
	);
	assert.deepEqual(measured, { ok: true, checkoutKb: 3 });
	assert.ok(
		urls[0]?.includes("/git/trees/main?recursive=1"),
		"the probe reads the tip tree of the ref being cloned, not /repos metadata",
	);

	// A truncated tree is itself the verdict: GitHub truncates above 100k
	// entries, which is past agent scale whatever the byte total says.
	const truncated = await probeRepoCheckoutKb(probeAuth, (async () =>
		treeResponse(1, true)) as typeof fetch);
	assert.deepEqual(truncated, {
		ok: false,
		error: "too_large_for_native",
		checkoutKb: null,
		reason: "tree_truncated",
	});

	// A slash-bearing branch is ambiguous against the trees route; the probe
	// keeps the gate by retrying the remote default tip.
	const retried: string[] = [];
	const missingRef = new Response("Not found", { status: 404 });
	const slashRef = await probeRepoCheckoutKb(
		{ ...probeAuth, ref: "feature/x" },
		(async (url: string) => {
			retried.push(String(url));
			if (retried.length === 1) return missingRef;
			assert.ok(missingRef.bodyUsed, "close the 404 body before probing HEAD");
			return treeResponse(1);
		}) as typeof fetch,
	);
	assert.deepEqual(slashRef, { ok: true, checkoutKb: 1 });
	assert.equal(retried.length, 2);
	assert.ok(retried[1]?.includes("/git/trees/HEAD?recursive=1"));

	// Fail-open on an unusable probe: rate limit, and a thrown fetch.
	assert.deepEqual(
		await probeRepoCheckoutKb(
			probeAuth,
			(async () =>
				new Response("", { status: 403 })) as unknown as typeof fetch,
		),
		{ ok: true, checkoutKb: null },
	);
	assert.deepEqual(
		await probeRepoCheckoutKb(probeAuth, (async () => {
			throw new Error(`network down for x-access-token:${TOKEN}`);
		}) as unknown as typeof fetch),
		{ ok: true, checkoutKb: null },
		"a probe failure must never carry the PAT out, and must fail open",
	);

	let fetchSignal: AbortSignal | null | undefined;
	const [stalledFetch, stalledBody] = await withTimeout(
		Promise.all([
			probeRepoCheckoutKb(probeAuth, ((_, init) => {
				fetchSignal = init?.signal;
				return new Promise<Response>(() => {});
			}) as typeof fetch),
			probeRepoCheckoutKb(
				probeAuth,
				(async () => new Response(new ReadableStream())) as typeof fetch,
			),
		]),
		5_000,
		"stalled checkout-size probes must return",
	);
	assert.ok(fetchSignal?.aborted, "the stalled fetch receives an abort");
	assert.deepEqual(stalledFetch, { ok: true, checkoutKb: null });
	assert.deepEqual(stalledBody, { ok: true, checkoutKb: null });
}

// ── Checkout-size ceiling → typed workstation escalation ─────────────
const oversizedDeps = {
	...cloneDeps,
	fetchImpl: treeFetch(REPO_CLONE_MAX_CHECKOUT_KB + 1),
};
const tooBig = await runRepoClone(oversizedDeps, cloneInput);
assert.equal(tooBig.ok, false);
assert.equal(tooBig.error, "too_large_for_native");
assert.equal(tooBig.escalate, "workstation", "oversize clone escalates typed");

// A sparse checkout is not exempt from the Git ceiling: isomorphic-git still
// downloads the tip tree's complete blob set. Exact paths automatically fall
// back to repo_load instead of forcing a workstation.
const fallbackCalls: Parameters<
	NonNullable<RepoCloneDeps["loadFilesFallback"]>
>[0][] = [];
const replacementCalls: Parameters<
	NonNullable<RepoCloneDeps["replaceFallbackSnapshot"]>
>[0][] = [];
const fallbackFiles = [{ path: "packages/db/README.md", bytes: 1 }];
const fallbackDeps = {
	...oversizedDeps,
	loadFilesFallback: async (input: (typeof fallbackCalls)[number]) => {
		fallbackCalls.push(input);
		return { ok: true, files: fallbackFiles, fileCount: fallbackFiles.length };
	},
};
const sparseTooBig = await runRepoClone(
	{
		...fallbackDeps,
		replaceFallbackSnapshot: async (files) => {
			replacementCalls.push(files);
		},
	},
	sparseInput,
);
assert.equal(sparseTooBig.ok, true);
assert.equal(sparseTooBig.mode, "repo_load_fallback");
assert.equal(sparseTooBig.gitAvailable, false);
assert.equal(sparseTooBig.snapshotIsolated, true);
assert.deepEqual(sparseTooBig.cloneSkipped, {
	reason: "too_large_for_native",
	checkoutKb: REPO_CLONE_MAX_CHECKOUT_KB + 1,
	limitKb: REPO_CLONE_MAX_CHECKOUT_KB,
	oversizeReason: "tree_bytes",
});
assert.deepEqual(fallbackCalls, [{ ref: "main", paths: ["packages/db"] }]);
assert.deepEqual(replacementCalls, [
	[{ path: "packages/db/README.md", bytes: 1 }],
]);

const isolationFailure = await runRepoClone(
	{
		...fallbackDeps,
		replaceFallbackSnapshot: async () => {
			throw new Error("replacement failed");
		},
	},
	sparseInput,
);
assert.equal(isolationFailure.ok, false);
assert.equal(isolationFailure.error, "repo_load_fallback_isolation_failed");
assert.equal(isolationFailure.escalate, "workstation");

const isolationUnavailable = await runRepoClone(fallbackDeps, sparseInput);
assert.equal(isolationUnavailable.ok, false);
assert.equal(
	isolationUnavailable.error,
	"repo_load_fallback_isolation_unavailable",
);
assert.equal(isolationUnavailable.escalate, "workstation");

// Register the native Git factory at Workspace construction. A client getter
// alone must not pass this test while every repository operation fails at runtime.
{
	const result = await workspaceClient.git.cli({
		argv: ["init"],
		cwd: "/workspace/repo",
	});
	assert.equal(result.exitCode, 0, JSON.stringify(result));
	const status = await workspaceClient.git.cli({
		argv: ["status", "--short"],
		cwd: "/workspace/repo",
	});
	assert.equal(status.exitCode, 0, JSON.stringify(status));
	assert.equal(status.stdout.trim(), "");
}

{
	const path = "guarded-undo.txt";
	await ws.writeFile(path, "before");
	const receipt = await writeReversibleWorkspaceFile(ws, path, "approved");
	assert.equal(receipt.previousContent, "before");
	await ws.writeFile(path, "newer");
	await assert.rejects(
		restoreWorkspaceFile(ws, path, "approved", receipt.previousContent),
		/workspace_rollback_conflict/,
	);
	assert.equal(await ws.readFile(path), "newer");
	await ws.deleteFile(path);
	await assert.rejects(
		restoreWorkspaceFile(ws, path, "approved", receipt.previousContent),
		/workspace_rollback_conflict/,
	);
	assert.equal(await ws.readFile(path), null);
	const created = await writeReversibleWorkspaceFile(ws, path, "");
	assert.equal(created.previousContent, null);
	await restoreWorkspaceFile(ws, path, "", created.previousContent);
	assert.equal(await ws.readFile(path), null);
	await ws.writeFile(path, "");
	const empty = await writeReversibleWorkspaceFile(ws, path, "approved");
	await restoreWorkspaceFile(ws, path, "approved", empty.previousContent);
	assert.equal(await ws.readFile(path), "");
	await assert.rejects(
		restoreWorkspaceFile(ws, path, "", undefined as never),
		/Invalid reversible/,
	);
	assert.equal(await ws.readFile(path), "");
	await assert.rejects(
		writeReversibleWorkspaceFile(ws, path, "x".repeat(250001)),
		/reversible workspace limit/,
	);
	assert.equal(await ws.readFile(path), "");
}

// Use the REAL installed WorkerShellBackend through the owning VFS. Native
// get and entrypoint primitives never execute shell code or external I/O.
{
	const events: Record<string, unknown>[] = [];
	const originalLog = console.log;
	const names: string[] = [];
	const callbacks: Array<() => unknown> = [];
	const workspaceIdentity = {
		binding: "FICTIONAL_WORKSPACE",
		id: "fictional-workspace",
	};
	const host = { fictional: true };
	let proxyCalls = 0;
	let entrypoints = 0;
	let disposals = 0;
	const ctx = {
		exports: {
			WorkspaceServiceProxy: ({ props }: { props: unknown }) => {
				assert.deepEqual(props, workspaceIdentity);
				proxyCalls++;
				return host;
			},
		},
	};
	const entrypoint = {
		[Symbol.dispose]() {
			disposals++;
		},
	};
	const stub = {
		getEntrypoint() {
			entrypoints++;
			return entrypoint;
		},
		dispose() {
			disposals++;
		},
	};
	const loader = {
		load() {
			throw new Error("shell must retain named get");
		},
		get(name: string, callback: () => unknown) {
			assert.equal(this, loader);
			names.push(name);
			callbacks.push(callback);
			return stub;
		},
	};
	console.log = (value: unknown) => events.push(JSON.parse(String(value)));
	try {
		const workspace = createTediWorkspaceVfs(makeStorage(), {
			execution: { ctx, loader, workspace: workspaceIdentity } as never,
		});
		await workspace.ready("isolate");
		assert.equal(proxyCalls, 0);
		const manifest = callbacks[0]!() as {
			globalOutbound: unknown;
			env: { HOST: unknown };
		};
		assert.equal(manifest.globalOutbound, null);
		assert.equal(manifest.env.HOST, host);
		await workspace.close();
		await workspace.ready("isolate");
		assert.ok(names[0]);
		assert.deepEqual(names, [names[0], names[0]]);
		assert.equal(proxyCalls, 1);
		assert.equal(entrypoints, 2);
		await workspace.close();
		assert.equal(disposals, 2);
		assert.deepEqual(
			events.map((event) => event.phase),
			["attempted", "returned", "attempted", "returned"],
		);
		assert.equal(JSON.stringify(events).includes("fictional-workspace"), false);
		assert.throws(
			() =>
				createTediWorkspaceVfs(makeStorage(), {
					execution: { ctx, workspace: workspaceIdentity } as never,
				}),
			/requires/,
		);
	} finally {
		console.log = originalLog;
	}
}
