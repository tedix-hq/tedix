import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { setTimeout } from "node:timers/promises";
import {
	BROAD_MONOREPO_PATHS,
	monorepoTree,
} from "../test/monorepo-tree-fixture";
import {
	RepoAuthError,
	RepoNotFoundError,
	RepoRateLimitError,
	RepoSecondaryRateLimitError,
	RepoSelectionTooLargeError,
	RepoTimeoutError,
	RepoTreeTruncatedError,
	RepoUnsafeRefError,
} from "./repo-errors";
import { ghFetchResponse } from "./repo-github-fetch";
import { loadRepoFilesResult, readRepoBlob } from "./repo-reads";
import { commitRepoChanges, ghWrite, openPullRequest } from "./repo-writes";

const realFetch = globalThis.fetch;
const repo = { owner: "tedix", repo: "platform", token: "fixture-token" };
const read = { ...repo, ref: "main", paths: [] };
const repoUrl = "https://api.github.com/repos/tedix/platform";
const treePath = "/git/trees/main?recursive=1";

type MockRoute =
	| Response
	| ((init: RequestInit) => Response | Promise<Response>);

function mockGitHub(routes: Record<string, MockRoute>): void {
	globalThis.fetch = async (input, init = {}) => {
		const url = String(input);
		assert.ok(url.startsWith(`${repoUrl}/`), `unexpected GitHub URL: ${url}`);
		assert.equal(
			new Headers(init.headers).get("Authorization"),
			"Bearer fixture-token",
		);
		const key = `${init.method ?? "GET"} ${url.slice(repoUrl.length)}`;
		assert.ok(Object.hasOwn(routes, key), `unexpected GitHub request: ${key}`);
		const route = routes[key]!;
		return typeof route === "function" ? route(init) : route.clone();
	};
}

function blob(content: string): Response {
	return Response.json({
		content: Buffer.from(content).toString("base64"),
		encoding: "base64",
	});
}

function tree(entries: unknown[], truncated = false): Response {
	return Response.json({ tree: entries, truncated });
}

// A full read ignores directories; selected reads match whole path segments.
{
	const files = [
		{ path: "src/index.ts", content: "export const index = 1;\n" },
		{ path: "src/index.tsx", content: "export const component = <div />;\n" },
		{ path: "src-archive/index.ts", content: "archived source\n" },
	];
	const routes = {
		[`GET ${treePath}`]: tree([
			{ type: "tree", path: "src", sha: "directory", size: 0 },
			...files.map(({ path, content }, index) => ({
				type: "blob",
				path,
				sha: `file-${index}`,
				size: content.length,
			})),
		]),
	};
	const blobs = files.map(({ content }, index) => ({
		[`GET /git/blobs/file-${index}`]: blob(content),
	}));
	mockGitHub(Object.assign({}, routes, ...blobs));
	const all = await loadRepoFilesResult(read);
	assert.deepEqual(
		all.files.sort((a, b) => a.path.localeCompare(b.path)),
		[...files].sort((a, b) => a.path.localeCompare(b.path)),
	);

	mockGitHub({ ...routes, ...blobs[0], ...blobs[1] });
	assert.deepEqual(
		(await loadRepoFilesResult({ ...read, paths: ["src/"] })).files.sort(
			(a, b) => a.path.localeCompare(b.path),
		),
		files.slice(0, 2),
	);

	mockGitHub({ ...routes, ...blobs[0] });
	assert.deepEqual(
		(await loadRepoFilesResult({ ...read, paths: ["src/index.ts"] })).files,
		files.slice(0, 1),
	);
}

// A real newline in the provider's base64 and multibyte UTF-8 must both survive.
{
	const text = "Repository text — état must survive 🙂.\n".repeat(2);
	const encoded = Buffer.from(text).toString("base64");
	mockGitHub({
		"GET /git/blobs/wrapped": Response.json({
			content: `${encoded.slice(0, 60)}\n${encoded.slice(60)}\n`,
			encoding: "base64",
		}),
		"GET /git/blobs/plain": Response.json({
			content: "plain text",
			encoding: "utf-8",
		}),
	});
	assert.equal(await readRepoBlob({ ...repo, sha: "wrapped" }), text);
	assert.equal(await readRepoBlob({ ...repo, sha: "plain" }), "plain text");
}

// A truncated tree can recover explicit files, but cannot expand directories.
{
	const path = "src/notes #1.md";
	mockGitHub({
		[`GET ${treePath}`]: tree([], true),
		"GET /contents/src/notes%20%231.md?ref=main": Response.json({
			type: "file",
			path,
			sha: "notes",
			size: 5,
		}),
		"GET /contents/src/missing.ts?ref=main": new Response(null, {
			status: 404,
		}),
		"GET /contents/docs?ref=main": Response.json([
			{ type: "file", path: "docs/hidden.md", sha: "hidden", size: 5 },
		]),
		"GET /git/blobs/notes": blob("notes"),
	});
	await assert.rejects(loadRepoFilesResult(read), RepoTreeTruncatedError);
	const result = await loadRepoFilesResult({
		...read,
		paths: [path, "src/missing.ts", "docs/"],
	});
	assert.deepEqual(result.files, [{ path, content: "notes" }]);
	assert.deepEqual(result.skippedDirectories, ["docs"]);
}

// Callers must distinguish credentials, missing repositories and rate limits.
for (const [status, expected] of [
	[401, RepoAuthError],
	[403, RepoAuthError],
	[404, RepoNotFoundError],
] as const) {
	mockGitHub({ [`GET ${treePath}`]: new Response(null, { status }) });
	await assert.rejects(loadRepoFilesResult(read), expected, `GitHub ${status}`);
}

for (const resetHeader of ["1893456000", "abc"]) {
	mockGitHub({
		[`GET ${treePath}`]: new Response(null, {
			status: 403,
			headers: {
				"x-ratelimit-reset": resetHeader,
				"x-ratelimit-remaining": "0",
			},
		}),
	});
	await assert.rejects(loadRepoFilesResult(read), (err: unknown) => {
		assert.ok(err instanceof RepoRateLimitError);
		if (resetHeader === "abc") {
			assert.equal(err.message, "GitHub rate limit exceeded");
		} else {
			assert.equal(err.resetAt, 1893456000);
		}
		return true;
	});
}

// Unsafe inputs must be rejected without sending an authenticated request.
{
	mockGitHub({});
	for (const owner of ["", ".", "..", "a/b"]) {
		await assert.rejects(
			loadRepoFilesResult({ ...read, owner }),
			RepoUnsafeRefError,
		);
	}
	await assert.rejects(
		loadRepoFilesResult({
			...read,
			ref: "../../../../victim/secret/git/trees/main",
		}),
		RepoUnsafeRefError,
	);
}

// The metadata budget refuses wide selections before any blob is fetched.
{
	mockGitHub({ [`GET ${treePath}`]: tree(monorepoTree()) });
	await assert.rejects(
		loadRepoFilesResult({
			...read,
			paths: BROAD_MONOREPO_PATHS,
			maxFiles: 200,
		}),
		(err: unknown) => {
			assert.ok(err instanceof RepoSelectionTooLargeError);
			assert.equal(err.reason, "file_count");
			assert.equal(
				err.selection.paths.find(({ path }) => path === "memory")?.fileCount,
				0,
			);
			return true;
		},
	);
	await assert.rejects(
		loadRepoFilesResult({ ...read, paths: ["docs"], maxBytes: 500_000 }),
		{ name: "RepoSelectionTooLargeError", reason: "bytes" },
	);
}

// Delivery keeps only a bounded number of downloads active and retains no text.
{
	const content = "y".repeat(10_000);
	const paths = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`);
	let inFlight = 0;
	let peakInFlight = 0;
	async function download() {
		inFlight++;
		peakInFlight = Math.max(peakInFlight, inFlight);
		await setTimeout(1);
		inFlight--;
		return blob(content);
	}
	function serveFiles(declaredSize: number) {
		mockGitHub({
			[`GET ${treePath}`]: tree(
				paths.map((path, i) => ({
					type: "blob",
					path,
					sha: `file-${i}`,
					size: declaredSize,
				})),
			),
			...Object.fromEntries(
				paths.map((_, i) => [`GET /git/blobs/file-${i}`, download]),
			),
		});
	}
	serveFiles(content.length);
	const delivered: string[] = [];
	const result = await loadRepoFilesResult({
		...read,
		onFile: async (file) => {
			assert.equal(file.content, content);
			delivered.push(file.path);
		},
	});
	assert.deepEqual(delivered.sort(), [...paths].sort());
	assert.deepEqual(
		result.loaded.map(({ path, bytes }) => [path, bytes]).sort(),
		delivered.map((path) => [path, content.length]),
	);
	assert.deepEqual(result.files, []);
	assert.ok(peakInFlight <= 6, `too many active downloads: ${peakInFlight}`);

	serveFiles(1);
	const maxBytes = 50_000;
	let deliveredBytes = 0;
	await assert.rejects(
		loadRepoFilesResult({
			...read,
			maxBytes,
			onFile: async (file) => {
				deliveredBytes += Buffer.byteLength(file.content);
			},
		}),
		{ name: "RepoSelectionTooLargeError", reason: "bytes" },
	);
	assert.ok(deliveredBytes <= maxBytes);
}

const baseSha = "a".repeat(40);
const baseTreeSha = "b".repeat(40);
const blobSha = "c".repeat(40);
const newTreeSha = "d".repeat(40);
const commitSha = "e".repeat(40);
const branchRef = "refs/heads/feat/test-branch";
const content = "€🙂".repeat(10_000);
const commit = {
	...repo,
	baseRef: "feature/base",
	branch: "feat/test-branch",
	message: "Update repository files",
	changes: [
		{ path: "src/hello.ts", content },
		{ path: "src/delete-me.ts", content: null },
	],
};

// The same change must create a new branch or fast-forward an existing one.
for (const existing of [false, true]) {
	let published = false;
	let blobWrites = 0;
	const routes: Record<string, MockRoute> = {
		[`GET /git/commits/${baseSha}`]: Response.json({
			tree: { sha: baseTreeSha },
		}),
		"POST /git/blobs": (request) => {
			blobWrites++;
			const body = JSON.parse(String(request.body));
			assert.equal(body.encoding, "base64");
			assert.equal(body.content, Buffer.from(content).toString("base64"));
			return Response.json({ sha: blobSha });
		},
		"POST /git/trees": (request) => {
			const body = JSON.parse(String(request.body));
			assert.equal(body.base_tree, baseTreeSha);
			assert.deepEqual(
				body.tree.map(({ path, sha }: { path: string; sha: unknown }) => [
					path,
					sha,
				]),
				[
					["src/hello.ts", blobSha],
					["src/delete-me.ts", null],
				],
			);
			return Response.json({ sha: newTreeSha });
		},
		"POST /git/commits": (request) => {
			const body = JSON.parse(String(request.body));
			assert.deepEqual(body.parents, [baseSha]);
			assert.equal(body.tree, newTreeSha);
			return Response.json({ sha: commitSha });
		},
		"POST /git/refs": (request) => {
			assert.deepEqual(JSON.parse(String(request.body)), {
				ref: branchRef,
				sha: commitSha,
			});
			if (existing) {
				return Response.json(
					{ message: "Reference already exists" },
					{ status: 422 },
				);
			}
			published = true;
			return Response.json({ sha: commitSha });
		},
	};
	if (existing) {
		routes[`PATCH /git/${branchRef}`] = (request) => {
			assert.deepEqual(JSON.parse(String(request.body)), {
				sha: commitSha,
				force: false,
			});
			published = true;
			return Response.json({ sha: commitSha });
		};
	} else {
		routes["GET /git/ref/heads/feature/base"] = Response.json({
			object: { sha: baseSha },
		});
	}
	mockGitHub(routes);
	assert.deepEqual(
		await commitRepoChanges({
			...commit,
			baseRef: existing ? baseSha : commit.baseRef,
		}),
		{ commitSha, branchRef },
	);
	assert.ok(published, "branch points to the prepared commit");
	assert.equal(blobWrites, 1, "deleting a file does not create a blob");
}

{
	mockGitHub({});
	for (const path of [
		"../../SOUL.md",
		"/etc/passwd",
		"repo/../x",
		"",
		"a//b",
		"./evil",
	]) {
		await assert.rejects(
			commitRepoChanges({ ...commit, changes: [{ path, content: "x" }] }),
			RepoUnsafeRefError,
		);
	}
}

// A rejected write releases its unused response body.
for (const [status, expected] of [
	[401, RepoAuthError],
	[403, RepoAuthError],
	[404, RepoNotFoundError],
	[422, /GitHub API error: 422/],
	[500, /GitHub API error: 500/],
] as const) {
	const response = Response.json({}, { status });
	mockGitHub({ "POST /git/refs": () => response });
	await assert.rejects(
		ghWrite(`${repoUrl}/git/refs`, "POST", {}, repo.token),
		expected,
	);
	assert.ok(response.bodyUsed, `close the GitHub ${status} response body`);
}

{
	const response = Response.json(
		{},
		{ status: 403, headers: { "Retry-After": "60" } },
	);
	mockGitHub({ "GET /git/ref/heads/feature/base": () => response });
	await assert.rejects(commitRepoChanges(commit), (err: unknown) => {
		assert.ok(err instanceof RepoSecondaryRateLimitError);
		assert.equal(err.retryAfter, 60);
		assert.ok(!err.message.includes(repo.token));
		return true;
	});
	assert.ok(response.bodyUsed, "close the rate-limited read response body");
}

{
	const request = {
		head: commit.branch,
		base: "main",
		title: "Update repository files",
		body: "Describe the update.",
	};
	const url = "https://github.com/tedix/platform/pull/42";
	mockGitHub({
		"POST /pulls": (init) => {
			assert.deepEqual(JSON.parse(String(init.body)), request);
			return Response.json({ html_url: url, number: 42 });
		},
	});
	assert.deepEqual(await openPullRequest({ ...repo, ...request }), {
		url,
		number: 42,
	});
}

// Exercise actual cancellation on both request paths with a local hung server.
{
	const sockets = new Set<Socket>();
	const server = createServer(() => {});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hang`;
	globalThis.fetch = realFetch;
	const timeoutMs = 150;
	try {
		for (const call of [
			() => ghFetchResponse(url, repo.token, undefined, timeoutMs),
			() => ghWrite(url, "POST", {}, repo.token, false, timeoutMs),
		]) {
			await assert.rejects(call(), (err: unknown) => {
				assert.ok(err instanceof RepoTimeoutError);
				assert.equal(err.timeoutMs, timeoutMs);
				assert.equal(err.retryable, true);
				return true;
			});
		}
	} finally {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}
