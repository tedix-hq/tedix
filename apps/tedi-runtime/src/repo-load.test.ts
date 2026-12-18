import { type SQL } from "drizzle-orm";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "@tedix/db/query-client";
/**
 * Offline unit tests for the repo_load tool helpers.
 *
 * Tests run entirely offline — no Worker runtime, no D1, no real GitHub API.
 * `globalThis.fetch` is mocked per test.
 *
 * Run: `bun run src/repo-load.test.ts`
 */

import assert from "node:assert/strict";
import { encryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { REPO_CLONE_MAX_CHECKOUT_KB } from "./repo-checkout-budget";
import { runRepoClone } from "./repo-clone";
import { RepoTreeTruncatedError, RepoUnsafeRefError } from "./repo-errors";
import { mapRepoError, runRepoLoad, type RepoLoadDeps } from "./repo-load";
import { REPO_LOAD_MAX_FILES } from "./repo-load-limits";
import { parseRepoUrl } from "./repo-url";
import {
	BROAD_MONOREPO_PATHS,
	monorepoTree,
	monorepoTreeBytes,
} from "../test/monorepo-tree-fixture";

// ── Helpers ────────────────────────────────────────────────────────────────────

function jsonResponse(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

/** A master key (base64 of 32 bytes) suitable for encrypt/decrypt tests. */
const TEST_MASTER_KEY = btoa(
	String.fromCharCode(...new Uint8Array(32).fill(7)),
);
const TEST_TEDI_ID = "tedi-00000000-0000-0000-0000-000000000001";
const TEST_PAT = "ghp_test_pat_never_surfaced_in_output";
const REPO_URL = "https://github.com/acme/platform";
const ENC_PAT = await encryptTediSecret(
	TEST_MASTER_KEY,
	TEST_TEDI_ID,
	TEST_PAT,
);

/** Fixed persistence rows for repository orchestration checks. */
type PersistenceRow = Record<string, string | null>;
function makeDb(
	repoConfigRow: PersistenceRow | null,
	secretRow: PersistenceRow | null,
): DbQueryClient {
	return {
		async get<T>(query: SQL) {
			const { sql } = new SQLiteDialect().sqlToQuery(query);
			return (
				sql.includes("repo_config")
					? repoConfigRow
					: sql.includes("tedi_secrets")
						? secretRow
						: null
			) as T | null;
		},
	} as unknown as DbQueryClient;
}

/** Build deps for happy-path runRepoLoad tests. */
async function happyDeps(
	writtenFiles: Map<string, string>,
	encryptedPat: string,
) {
	return {
		db: makeDb(
			{ repo_config: JSON.stringify({ repoUrl: REPO_URL, branch: "main" }) },
			{ encrypted_value: encryptedPat },
		),
		masterKey: TEST_MASTER_KEY,
		writeFile: async (path: string, content: string) => {
			writtenFiles.set(path, content);
		},
	};
}

/** Deps with a given repo_config value and secret row; writes are discarded. */
function configDeps(
	repoConfig: string | null,
	encryptedValue: string | null = ENC_PAT,
	masterKey: string | undefined = TEST_MASTER_KEY,
): RepoLoadDeps {
	return {
		db: makeDb(
			repoConfig === null ? null : { repo_config: repoConfig },
			encryptedValue === null ? null : { encrypted_value: encryptedValue },
		),
		masterKey,
		writeFile: async () => {},
	};
}

/** Mock GitHub with a non-truncated tree and one blob body for every sha. */
function mockTree(
	tree: Array<{ path: string; sha: string; size: number }>,
	blob: string,
) {
	globalThis.fetch = async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input.toString();
		if (url.includes("/git/trees/")) {
			return jsonResponse({
				truncated: false,
				tree: tree.map((entry) => ({ type: "blob", ...entry })),
			});
		}
		if (url.includes("/git/blobs/")) {
			return jsonResponse({ content: btoa(blob), encoding: "base64" });
		}
		return jsonResponse({}, 200);
	};
}

/** Capture console.warn/error/log text while `run` executes. */
async function captureConsole<T>(
	run: () => Promise<T>,
): Promise<{ result: T; logs: string[] }> {
	const logs: string[] = [];
	const original = {
		warn: console.warn,
		error: console.error,
		log: console.log,
	};
	const capture = (...args: unknown[]) => {
		logs.push(
			args
				.map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
				.join(" "),
		);
	};
	console.warn = console.error = console.log = capture;
	try {
		return { result: await run(), logs };
	} finally {
		Object.assign(console, original);
	}
}

const URL_JSON = JSON.stringify({ repoUrl: REPO_URL });

// ── parseRepoUrl ───────────────────────────────────────────────────────────────

for (const url of [
	"https://github.com/owner/repo",
	"https://github.com/owner/repo.git",
	"github.com/owner/repo",
	"https://github.com/owner/repo/",
]) {
	assert.deepEqual(parseRepoUrl(url), { owner: "owner", repo: "repo" }, url);
}

for (const url of [
	"https://gitlab.com/owner/repo",
	"https://github.com/owner;injected/repo",
	"https://github.com/owner with space/repo",
	"https://github.com/owner",
	"",
]) {
	assert.equal(parseRepoUrl(url), null, url);
}

// ── mapRepoError: cases runRepoLoad cannot reach end to end ───────────────────
// tree_truncated only fires when a truncated tree is read without paths, and
// runRepoLoad always sends paths (the Contents API fallback runs instead).

{
	const truncated = mapRepoError(
		new RepoTreeTruncatedError("acme", "platform", "main"),
	);
	assert.equal(truncated.error, "tree_truncated");
	assert.ok(typeof truncated.hint === "string" && truncated.hint.length > 0);

	const unsafe = mapRepoError(new RepoUnsafeRefError("../../../victim"));
	assert.equal(unsafe.error, "invalid_path", "never repo_load_failed");
	assert.ok(typeof unsafe.hint === "string" && unsafe.hint.length > 0);

	assert.equal(
		mapRepoError(new Error("some unexpected error")).error,
		"repo_load_failed",
	);
}

// ── runRepoLoad: refusals before any GitHub call ──────────────────────────────

{
	let fetched = false;
	globalThis.fetch = async () => {
		fetched = true;
		return jsonResponse({}, 200);
	};
	const throwingDb = {
		get: async () => {
			throw new Error("D1 connection refused");
		},
	} as unknown as DbQueryClient;

	const cases: Array<
		[string, RepoLoadDeps, Partial<{ paths: string[]; ref: string }>, string]
	> = [
		["absent row", configDeps(null, null), {}, "no_repo_config"],
		[
			"D1 read throws",
			{ ...configDeps(null), db: throwingDb },
			{},
			"repo_config_read_failed",
		],
		[
			"unparseable config",
			configDeps("{ not valid json {{{{", null),
			{},
			"repo_config_read_failed",
		],
		[
			"non-GitHub host",
			configDeps(
				JSON.stringify({ repoUrl: "https://gitlab.com/owner/repo" }),
				null,
			),
			{},
			"invalid_repo_url",
		],
		[
			"no master key",
			configDeps(URL_JSON, null, undefined),
			{},
			"no_github_pat",
		],
		["no secret row", configDeps(URL_JSON, null), {}, "no_github_pat"],
		["empty paths", configDeps(URL_JSON), { paths: [] }, "paths_required"],
		[
			"ref charset",
			configDeps(URL_JSON),
			{ ref: "branch$injection" },
			"invalid_ref",
		],
		// Passes the charset regex; the dot-segment guard must catch it.
		[
			"ref traversal",
			configDeps(URL_JSON),
			{ ref: "../../../../victim/secret/git/trees/main" },
			"invalid_ref",
		],
		[
			"path traversal",
			configDeps(URL_JSON),
			{ paths: ["../../../victim-org/secret-repo/contents/.env"] },
			"invalid_path",
		],
	];
	for (const [name, deps, input, error] of cases) {
		const result = await runRepoLoad(deps, {
			tediId: TEST_TEDI_ID,
			paths: ["src/index.ts"],
			...input,
		});
		assert.deepEqual(result, { ok: false, error }, name);
	}
	assert.equal(fetched, false, "no GitHub call for any refused input");
}

// ── runRepoLoad: decrypted PAT reaches GitHub; "src/" loads into repo/ ─────────

{
	const fileContent = "export const x = 42;";
	let capturedAuthHeader: string | null = null;
	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input.toString();
		capturedAuthHeader =
			(init?.headers as Record<string, string> | undefined)?.Authorization ??
			null;
		if (url.includes("/git/trees/")) {
			return jsonResponse({
				truncated: false,
				tree: [
					{
						type: "blob",
						path: "src/index.ts",
						sha: "blob-sha-1",
						size: fileContent.length,
					},
				],
			});
		}
		return jsonResponse({ content: btoa(fileContent), encoding: "base64" });
	};

	const written = new Map<string, string>();
	// The trailing slash must not trip the empty-segment path guard.
	const result = await runRepoLoad(await happyDeps(written, ENC_PAT), {
		tediId: TEST_TEDI_ID,
		paths: ["src/"],
	});

	assert.equal(result.ok, true);
	assert.equal(result.owner, "acme");
	assert.equal(result.repo, "platform");
	assert.equal(result.ref, "main", "ref defaults to branch from config");
	assert.equal(result.fileCount, 1);
	assert.equal(written.get("repo/src/index.ts"), fileContent);
	assert.ok(
		String(capturedAuthHeader).includes(TEST_PAT),
		"decrypted PAT sent to GitHub API",
	);
}

// ── runRepoLoad: custom ref overrides config branch ───────────────────────────

{
	let capturedUrl = "";
	globalThis.fetch = async (input: RequestInfo | URL) => {
		capturedUrl = typeof input === "string" ? input : input.toString();
		return jsonResponse({ truncated: false, tree: [] });
	};
	await runRepoLoad(
		configDeps(JSON.stringify({ repoUrl: REPO_URL, branch: "develop" })),
		{ tediId: TEST_TEDI_ID, paths: ["src/"], ref: "feature/custom" },
	);
	assert.ok(capturedUrl.includes("feature/custom"), capturedUrl);
}

// ── runRepoLoad: caps refuse the whole batch, never a partial write ───────────

{
	const tooMany = Array.from({ length: REPO_LOAD_MAX_FILES + 1 }, (_, i) => ({
		path: `src/file${i}.ts`,
		sha: `sha-${i}`,
		size: 1,
	}));
	mockTree(tooMany, "x");
	const written = new Map<string, string>();
	const result = await runRepoLoad(await happyDeps(written, ENC_PAT), {
		tediId: TEST_TEDI_ID,
		paths: ["src/"],
	});
	assert.equal(result.error, "too_many_files");
	assert.equal(written.size, 0, "no files written when too_many_files");

	// A caller's maxFiles below the match count also refuses.
	const clamped = await runRepoLoad(await happyDeps(written, ENC_PAT), {
		tediId: TEST_TEDI_ID,
		paths: ["src/"],
		maxFiles: 1,
	});
	assert.equal(clamped.error, "too_many_files");
	assert.equal(clamped.limit, 1);
	assert.equal(written.size, 0);
}

{
	// 200 files × 25,001 bytes = 5,000,200 bytes, over the 5 MB buffered cap.
	const perFileContent = "x".repeat(25_001);
	const fileCount = 200;
	const expectedTotal = perFileContent.length * fileCount;
	mockTree(
		Array.from({ length: fileCount }, (_, i) => ({
			path: `src/big${i}.ts`,
			sha: `sha-big-${i}`,
			size: perFileContent.length,
		})),
		perFileContent,
	);
	const written = new Map<string, string>();
	const result = await runRepoLoad(await happyDeps(written, ENC_PAT), {
		tediId: TEST_TEDI_ID,
		paths: ["src/"],
	});
	assert.equal(result.error, "batch_too_large");
	assert.ok(
		typeof result.totalBytes === "number" && result.totalBytes >= expectedTotal,
	);
	assert.equal(written.size, 0, "no files written when batch_too_large");
}

// ── runRepoLoad: GitHub error responses map to stable errors ──────────────────

{
	const resetAt = 1_700_000_999;
	const cases: Array<[Response, Record<string, unknown>]> = [
		[jsonResponse({ message: "Not Found" }, 404), { error: "repo_not_found" }],
		[
			jsonResponse({ message: "Bad credentials" }, 401),
			{ error: "github_auth_failed" },
		],
		[
			jsonResponse({ message: "Rate limit exceeded" }, 403, {
				"x-ratelimit-reset": String(resetAt),
				"x-ratelimit-remaining": "0",
			}),
			{ error: "rate_limited", resetAt },
		],
		[
			jsonResponse({ message: "Secondary rate limit" }, 403, {
				"Retry-After": "45",
			}),
			{ error: "secondary_rate_limited", retryAfter: 45 },
		],
	];
	for (const [response, expected] of cases) {
		globalThis.fetch = async () => response.clone();
		const result = await runRepoLoad(configDeps(URL_JSON), {
			tediId: TEST_TEDI_ID,
			paths: ["src/index.ts"],
		});
		for (const [key, value] of Object.entries(expected)) {
			assert.equal(result[key], value, `${expected.error}: ${key}`);
		}
	}
}

// ── Secrets never surface: write failure with the PAT in scope ────────────────

{
	mockTree([{ path: "src/a.ts", sha: "sha-leak", size: 5 }], "hello");
	const { result, logs } = await captureConsole(() =>
		runRepoLoad(
			{
				...configDeps(JSON.stringify({ repoUrl: REPO_URL, branch: "main" })),
				writeFile: async () => {
					throw new Error("disk quota exceeded");
				},
			},
			{ tediId: TEST_TEDI_ID, paths: ["src/"] },
		),
	);
	assert.deepEqual(result, {
		ok: false,
		error: "workspace_write_failed",
		written: 0,
	});
	for (const line of logs) {
		assert.ok(!line.includes(TEST_PAT), `TOKEN in log: ${line.slice(0, 60)}`);
	}
}

{
	// decryptTediSecret throws on this value; the warning must omit it.
	const MALFORMED_CIPHER = "not-valid-ciphertext";
	const { logs } = await captureConsole(() =>
		runRepoLoad(configDeps(URL_JSON, MALFORMED_CIPHER), {
			tediId: TEST_TEDI_ID,
			paths: ["src/"],
		}),
	);
	assert.ok(logs.length > 0, "decrypt error is logged");
	for (const line of logs) {
		assert.ok(!line.includes(MALFORMED_CIPHER), "ciphertext absent from logs");
	}
}

// ── runRepoLoad: truncated repo uses the Contents API per path ────────────────

{
	globalThis.fetch = async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input.toString();
		if (url.includes("/git/trees/")) {
			return jsonResponse({ truncated: true, tree: [] });
		}
		// "src/" normalizes to "src", which the Contents API lists as a directory.
		if (url.includes("/contents/src")) {
			return jsonResponse([
				{ type: "file", path: "src/index.ts", sha: "sha-1", size: 10 },
			]);
		}
		return jsonResponse({ message: "Not Found" }, 404);
	};
	const written = new Map<string, string>();
	const result = await runRepoLoad(await happyDeps(written, ENC_PAT), {
		tediId: TEST_TEDI_ID,
		paths: ["src/"],
	});
	assert.equal(result.ok, true, "ok:true when only directory paths skipped");
	assert.equal(result.fileCount, 0);
	assert.deepEqual(result.skippedDirectories, ["src"]);
	assert.ok(typeof result.hint === "string" && result.hint.length > 0);
	assert.equal(written.size, 0);
}

{
	const fileContent = "export const x = 1;";
	globalThis.fetch = async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input.toString();
		if (url.includes("/git/trees/")) {
			return jsonResponse({ truncated: true, tree: [] });
		}
		if (url.includes("/contents/src") && url.includes("index.ts")) {
			return jsonResponse({
				type: "file",
				path: "src/index.ts",
				sha: "sha-exact",
				size: fileContent.length,
			});
		}
		if (url.includes("/git/blobs/sha-exact")) {
			return jsonResponse({ content: btoa(fileContent), encoding: "base64" });
		}
		return jsonResponse({ message: "Not Found" }, 404);
	};
	const written = new Map<string, string>();
	const result = await runRepoLoad(await happyDeps(written, ENC_PAT), {
		tediId: TEST_TEDI_ID,
		paths: ["src/index.ts"],
	});
	assert.equal(result.ok, true, "exact file path loads on a truncated repo");
	assert.equal(result.fileCount, 1);
	assert.equal(written.get("repo/src/index.ts"), fileContent);
	assert.ok(
		!result.skippedDirectories ||
			(result.skippedDirectories as string[]).length === 0,
	);
}

// ── clone_repo of broad monorepo paths: refused before any download ───────────
// Regression for the CTO tedi's isolate resets on 25 Oct: a broad selection
// (apps, packages, docs, scripts, memory) failed the native clone ceiling and
// fell back to repo_load, which downloaded every selected blob (~8,500 files,
// ~513 MB) into the Durable Object before checking its caps.

{
	const encPat = await encryptTediSecret(
		TEST_MASTER_KEY,
		TEST_TEDI_ID,
		TEST_PAT,
	);
	const tree = monorepoTree();
	let treeReads = 0;
	let blobReads = 0;
	const treeFetch = async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input.toString();
		if (url.includes("/git/trees/")) {
			treeReads++;
			return jsonResponse({ truncated: false, tree });
		}
		if (url.includes("/git/blobs/")) blobReads++;
		return jsonResponse({ content: btoa("x"), encoding: "base64" });
	};
	globalThis.fetch = treeFetch as typeof fetch;
	const written = new Map<string, string>();
	const deps = await happyDeps(written, encPat);
	let cloned = false;
	let resets = 0;
	const result = await runRepoClone(
		{
			db: deps.db,
			masterKey: deps.masterKey,
			fetchImpl: treeFetch as typeof fetch,
			clone: async () => {
				cloned = true;
			},
			removeCloneDir: async () => {
				resets++;
			},
			loadFilesFallback: ({ ref, paths }) =>
				runRepoLoad(deps, { tediId: TEST_TEDI_ID, paths, ref }),
			replaceFallbackSnapshot: async () => {
				throw new Error("a refused selection must not replace repo/");
			},
		},
		{ tediId: TEST_TEDI_ID, paths: BROAD_MONOREPO_PATHS },
	);

	assert.equal(
		monorepoTreeBytes(tree) > REPO_CLONE_MAX_CHECKOUT_KB * 1024,
		true,
	);
	assert.equal(result.ok, false);
	assert.equal(result.error, "too_large_for_native");
	assert.equal(result.escalate, "workstation");
	assert.equal(cloned, false, "no in-DO Git clone");
	assert.equal(blobReads, 0, "no blob content downloaded");
	assert.equal(written.size, 0, "nothing written to repo/");
	assert.equal(treeReads, 2, "only tree metadata: size probe + selection");
	assert.ok(resets >= 1, "repo/ is reset, never left half-replaced");
	const selection = result.selection as {
		fileCount: number;
		totalBytes: number;
		paths: Array<{ path: string; fileCount: number; bytes: number }>;
	};
	assert.equal(selection.fileCount, 8_483);
	assert.equal(selection.paths[0]?.path, "packages");
	assert.match(String(result.hint), /exact files/);
	const fallback = (result.fallback as { result: Record<string, unknown> })
		.result;
	assert.equal(fallback.error, "too_many_files");
	assert.equal(fallback.limit, REPO_LOAD_MAX_FILES);
	assert.ok(
		JSON.stringify(result).length < 4_000,
		"the refusal itself stays small",
	);
	assert.ok(!JSON.stringify(result).includes(TEST_PAT));
}

// ── repo_load writes files as they arrive, not after buffering all ────────────

{
	const encPat = await encryptTediSecret(
		TEST_MASTER_KEY,
		TEST_TEDI_ID,
		TEST_PAT,
	);
	const fileCount = 40;
	let blobReads = 0;
	let firstWriteAfterReads: number | null = null;
	globalThis.fetch = async (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : input.toString();
		if (url.includes("/git/trees/")) {
			return jsonResponse({
				truncated: false,
				tree: Array.from({ length: fileCount }, (_, i) => ({
					type: "blob",
					path: `src/f${i}.ts`,
					sha: `sha-${i}`,
					size: 3,
				})),
			});
		}
		blobReads++;
		await new Promise((resolve) => setTimeout(resolve, 1));
		return jsonResponse({ content: btoa("abc"), encoding: "base64" });
	};
	const written = new Map<string, string>();
	const deps = await happyDeps(written, encPat);
	const result = (await runRepoLoad(
		{
			...deps,
			writeFile: async (path, content) => {
				firstWriteAfterReads ??= blobReads;
				written.set(path, content);
			},
		},
		{ tediId: TEST_TEDI_ID, paths: ["src"] },
	)) as Record<string, unknown>;
	assert.equal(result.ok, true);
	assert.equal(result.fileCount, fileCount);
	assert.equal(result.totalBytes, fileCount * 3);
	assert.equal(written.size, fileCount);
	assert.ok(
		firstWriteAfterReads !== null && firstWriteAfterReads < fileCount,
		`first write happens before all blobs are read (${firstWriteAfterReads})`,
	);
}

// Raw streaming loads a file above 5 MB without buffering or starting the
// next blob before the preceding workspace write has finished.
{
	const encrypted = await encryptTediSecret(
		TEST_MASTER_KEY,
		TEST_TEDI_ID,
		TEST_PAT,
	);
	const chunk = new Uint8Array(64 * 1024).fill(255);
	let consumed = 0;
	let blobReads = 0;
	let stored = 0;
	globalThis.fetch = async (input, init) => {
		if (String(input).includes("/git/trees/")) {
			return jsonResponse({
				truncated: false,
				tree: [
					{
						type: "blob",
						path: "large.bin",
						sha: "large",
						size: 80 * chunk.byteLength,
					},
					{
						type: "blob",
						path: "next.bin",
						sha: "next",
						size: chunk.byteLength,
					},
				],
			});
		}
		assert.equal(
			new Headers(init?.headers).get("Accept"),
			"application/vnd.github.raw+json",
		);
		assert.equal(stored, blobReads, "fetch waits for durable write");
		const count = blobReads++ === 0 ? 80 : 1;
		let produced = 0;
		return new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					assert.ok(produced - consumed <= 2, "bounded stream read-ahead");
					if (produced++ === count) controller.close();
					else controller.enqueue(chunk);
				},
			}),
		);
	};
	const deps = await happyDeps(new Map(), encrypted);
	const result = await runRepoLoad(
		{
			...deps,
			writeFile: async () => {
				assert.fail("streaming must not decode into strings");
			},
			writeFileStream: async (path, content) => {
				assert.ok(path.startsWith("repo/"));
				const reader = content.getReader();
				try {
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						assert.equal(value[0], 255);
						consumed++;
					}
				} finally {
					reader.releaseLock();
				}
				stored++;
			},
		},
		{ tediId: TEST_TEDI_ID, paths: ["large.bin", "next.bin"] },
	);
	assert.equal(result.ok, true, "selection above 5 MB streams successfully");
	assert.equal(result.totalBytes, 81 * chunk.byteLength);
	assert.equal(result.fileCount, 2);
	assert.equal(stored, 2);

	let cancelled = false;
	blobReads = 0;
	globalThis.fetch = async (input) => {
		if (String(input).includes("/git/trees/")) {
			return jsonResponse({
				truncated: false,
				tree: [
					{
						type: "blob",
						path: "large.bin",
						sha: "large",
						size: 80 * chunk.byteLength,
					},
					{ type: "blob", path: "next.bin", sha: "next", size: 1 },
				],
			});
		}
		blobReads++;
		return new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(chunk);
				},
				cancel() {
					cancelled = true;
				},
			}),
		);
	};
	const failed = await runRepoLoad(
		{
			...deps,
			writeFileStream: async () => {
				throw new Error("storage unavailable");
			},
		},
		{ tediId: TEST_TEDI_ID, paths: ["large.bin", "next.bin"] },
	);
	assert.deepEqual(failed, {
		ok: false,
		error: "workspace_write_failed",
		written: 0,
	});
	assert.equal(cancelled, true, "failed storage cancels the download");
	assert.equal(blobReads, 1, "no subsequent blob fetched after failure");
}
