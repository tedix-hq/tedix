import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { MCP_FACET_TURN_INPUT, mcpFacetTurnProbe } from "../test/tedi-do";
import type { RepositoryConnection } from "./repository-read-client";
import { repositoryReadTools } from "./repository-read-tools";
import {
	selectTrustedTurnTools,
	untrustedTurnToolAllowlist,
} from "./turn-trust";

type Execute = (input: unknown, options: unknown) => Promise<any>;
type Reply = {
	status?: number;
	headers?: Record<string, string>;
	body: unknown;
};

const TOKEN = "fictional-token-value";
const SHA = "a".repeat(40);
const acme: RepositoryConnection = {
	ok: true,
	owner: "acme",
	repo: "shop",
	branch: "main",
	token: TOKEN,
};
const FENCE_OPEN = "<<<external_repository>>>\n";
const FENCE_CLOSE = "\n<<<end_external_repository>>>";
const fencedText = (text: string) => `${FENCE_OPEN}${text}${FENCE_CLOSE}`;

/** Tools over a scripted code host; every request is recorded. */
function build(
	routes: (url: URL) => Reply | undefined,
	connection: RepositoryConnection = acme,
) {
	const requests: { url: URL; init: RequestInit }[] = [];
	const tools = repositoryReadTools({
		connection: async () => connection,
		fetch: (async (input: unknown, init: RequestInit = {}) => {
			const url = new URL(String(input));
			requests.push({ url, init });
			const reply = routes(url) ?? { status: 404, body: {} };
			return new Response(
				typeof reply.body === "string"
					? reply.body
					: JSON.stringify(reply.body),
				{
					status: reply.status ?? 200,
					headers: {
						"content-type":
							typeof reply.body === "string"
								? "application/vnd.github.raw+json; charset=utf-8"
								: "application/json; charset=utf-8",
						...reply.headers,
					},
				},
			);
		}) as typeof fetch,
	});
	const run = (name: keyof typeof tools, input: unknown) =>
		(tools[name].execute as Execute)(input, {});
	return { tools, run, requests };
}

const NAMES = [
	"search_repository_code",
	"read_repository_file",
	"list_repository_commits",
	"read_repository_commit",
	"read_ci_status",
] as const;

// The deadline releases the tool even if the request never settles.
{
	const originalTimeout = AbortSignal.timeout;
	const deadline = new AbortController();
	try {
		AbortSignal.timeout = () => deadline.signal;
		const tools = repositoryReadTools({
			connection: async () => acme,
			fetch: async () => {
				setTimeout(() => deadline.abort(), 0);
				return new Promise<Response>(() => {});
			},
		});
		assert.deepEqual(
			await (tools.search_repository_code.execute as Execute)(
				{ query: "cart" },
				{},
			),
			{
				kind: "repository_error",
				message: "The code host did not answer in time",
			},
		);
	} finally {
		AbortSignal.timeout = originalTimeout;
	}
}

// Count bytes from the stream and reject even when the retained prefix parses.
{
	const prefix = '{"total_count":0,"items":[]}';
	const { run } = build(() => ({
		body: prefix.padEnd(2_000_000, " ") + " ",
		headers: { "content-type": "application/json" },
	}));
	assert.deepEqual(await run("search_repository_code", { query: "cart" }), {
		kind: "repository_error",
		message:
			"The code host returned more than 2 MB of data. Try a narrower request.",
	});
}

// Search rejects out-of-repository matches and caps files, excerpts and text.
{
	const { run, requests } = build(() => ({
		body: {
			total_count: 25,
			items: [
				{ path: "secret.ts", repository: { full_name: "other/private" } },
				...Array.from({ length: 24 }, (_, i) => ({
					path: `src/cart${i}.ts`,
					repository: { full_name: "Acme/Shop" },
					text_matches: [
						{ property: "path", fragment: "src/cart.ts" },
						{ property: "content", fragment: "x".repeat(900) },
						{ property: "content", fragment: "second" },
						{ property: "content", fragment: "third" },
						{ property: "content", fragment: "overflow" },
					],
				})),
			],
		},
	}));
	const result = await run("search_repository_code", {
		query: "addToCart",
		pathPrefix: "src/",
	});
	assert.equal(result.kind, "repository_code_search");
	assert.equal(result.files.length, 20);
	assert.deepEqual(result.files[0], {
		path: "src/cart0.ts",
		excerpts: [
			fencedText(`${"x".repeat(400)}…`),
			fencedText("second"),
			fencedText("third"),
		],
	});
	assert.equal(result.truncated, true);
	const request = requests[0]!;
	assert.equal(
		request.url.searchParams.get("q"),
		"addToCart repo:acme/shop path:src",
	);
	assert.equal(request.url.pathname, "/search/code");
	assert.equal(request.init.method, "GET");
	assert.equal(request.url.toString().includes(TOKEN), false);

	// A query cannot widen the search to another repository.
	const widened = await run("search_repository_code", {
		query: "password repo:other/private",
	});
	assert.equal(widened.kind, "repository_error");
	assert.equal(requests.length, 1);
}

// A file comes back as numbered, fenced lines within the line, character and
// byte bounds; a range reads another part.
{
	const text = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join(
		"\n",
	);
	const contents: Record<string, Reply> = {
		"/src/a%20b.ts": { body: `${text}\n` },
		"/big.txt": { body: "y".repeat(1_200_000) },
		"/wide.txt": { body: Array(400).fill("z".repeat(600)).join("\n") },
		"/logo.png": { body: "PNG\u0000\u0000" },
		"/src": { body: [{ name: "lib", type: "dir" }] },
	};
	const base = "/repos/acme/shop/contents";
	const { run, requests } = build((url) =>
		url.pathname.startsWith(base)
			? contents[url.pathname.slice(base.length)]
			: undefined,
	);
	const head = await run("read_repository_file", { path: "/src/a b.ts" });
	assert.equal(head.kind, "repository_file");
	assert.equal(head.startLine, 1);
	assert.equal(head.endLine, 400);
	assert.equal(head.totalLines, 1000);
	assert.equal(head.truncated, true);
	assert.ok(head.text.startsWith(`${FENCE_OPEN}1: line 1\n2: line 2\n`));
	assert.ok(head.text.endsWith(`400: line 400${FENCE_CLOSE}`));
	assert.equal(requests[0]!.url.searchParams.get("ref"), "main");

	const part = await run("read_repository_file", {
		path: "src/a b.ts",
		startLine: 990,
		endLine: 2000,
		ref: "release/1.2",
	});
	assert.equal(part.endLine, 1000);
	assert.equal(part.truncated, false);
	assert.ok(part.text.startsWith(`${FENCE_OPEN}990: line 990\n`));
	assert.equal(requests[1]!.url.searchParams.get("ref"), "release/1.2");

	const big = await run("read_repository_file", { path: "big.txt" });
	assert.equal(big.totalLines, null);
	assert.equal(big.truncated, true);

	const wide = await run("read_repository_file", { path: "wide.txt" });
	assert.ok(wide.text.length <= 40_000 + 100);
	assert.ok(wide.endLine < 400);
	assert.equal(wide.truncated, true);
	assert.ok(wide.text.startsWith(`${FENCE_OPEN}1: ${"z".repeat(500)}…\n`));

	assert.match(
		(await run("read_repository_file", { path: "logo.png" })).message,
		/not text/,
	);
	assert.deepEqual(
		(await run("read_repository_file", { path: "src" })).entries,
		[{ name: "lib", type: "folder" }],
	);

	// A path or ref that could leave the repository is refused unsent.
	const sent = requests.length;
	for (const bad of [
		{ path: "src/../../x" },
		{ path: "a.ts", ref: "main/../../../orgs/acme" },
		{ path: "a.ts", ref: "main?x=1" },
	])
		assert.equal(
			(await run("read_repository_file", bad)).kind,
			"repository_error",
		);
	assert.equal(requests.length, sent);
}

// Commits: bounded list with the Work-Item trailer, then one commit with a
// bounded diff.
{
	const workItem = "33333333-3333-4333-8333-333333333333";
	const commit = (n: number) => ({
		sha: String(n).padStart(40, "0"),
		commit: {
			message: `Fix ${"s".repeat(300)}\n\nBody\n\nWork-Item: ${workItem}\nAgent-Session: x`,
			author: null,
		},
	});
	const { run, requests } = build((url) =>
		url.pathname === "/repos/acme/shop/commits"
			? { body: Array.from({ length: 40 }, (_, i) => commit(i)) }
			: url.pathname === `/repos/acme/shop/commits/${SHA}`
				? {
						body: {
							...commit(1),
							sha: SHA,
							files: Array.from({ length: 120 }, (_, i) => ({
								filename: `src/f${i}.ts`,
								status: "modified",
								additions: 1,
								deletions: 0,
								patch: `@@ -1 +1 @@\n+${"p".repeat(7_000)}`,
							})),
						},
					}
				: undefined,
	);
	const list = await run("list_repository_commits", {
		path: "src/cart.ts",
		limit: 30,
	});
	assert.equal(list.kind, "repository_commits");
	assert.equal(list.commits.length, 30);
	assert.equal(list.commits[0].workItemId, workItem);
	assert.equal(list.commits[0].subject, fencedText(`Fix ${"s".repeat(196)}…`));
	assert.equal(requests[0]!.url.searchParams.get("per_page"), "30");
	assert.equal(requests[0]!.url.searchParams.get("path"), "src/cart.ts");
	assert.equal(requests[0]!.url.searchParams.get("sha"), "main");

	const one = await run("read_repository_commit", { sha: SHA.toUpperCase() });
	assert.equal(one.kind, "repository_commit");
	assert.equal(one.files.length, 100);
	assert.equal(one.filesTruncated, true);
	assert.equal(one.diffTruncated, true);
	assert.ok(one.diff.length <= 30_000 + 100);
	assert.ok(one.diff.startsWith(`${FENCE_OPEN}--- src/f0.ts\n@@ -1 +1 @@`));
}

// CI: the newest run of each workflow for the head of the default branch,
// failed jobs with their failed steps and first reported errors.
{
	const { run, requests } = build((url) => {
		const path = url.pathname;
		if (path === "/repos/acme/shop/commits/main") return { body: SHA };
		if (path === "/repos/acme/shop/actions/runs")
			return {
				body: {
					workflow_runs: [
						{
							id: 12,
							workflow_id: 1,
							name: "Tests",
							path: ".github/workflows/tests.yml@refs/heads/main",
							status: "completed",
							conclusion: "failure",
						},
						{
							id: 11,
							workflow_id: 1,
							name: "Tests",
							status: "completed",
							conclusion: "success",
						},
					],
				},
			};
		if (path === "/repos/acme/shop/actions/runs/12/jobs")
			return {
				body: {
					jobs: [
						{ id: 70, name: "build", conclusion: "success", steps: [] },
						{
							id: 71,
							name: "unit",
							conclusion: "failure",
							steps: [
								{ name: "Install", conclusion: "success" },
								{ name: "Run tests", conclusion: "failure" },
							],
						},
					],
				},
			};
		if (path === "/repos/acme/shop/check-runs/71/annotations")
			return {
				body: [
					{ annotation_level: "warning", message: "old runtime" },
					{
						annotation_level: "failure",
						path: "src/cart.test.ts",
						start_line: 42,
						message: "e".repeat(400),
					},
				],
			};
		if (path === "/repos/acme/shop/actions/workflows/full-suite.yml/runs")
			return {
				body: { workflow_runs: [{ head_sha: SHA, conclusion: "failure" }] },
			};
		return undefined;
	});
	const status = await run("read_ci_status", {});
	assert.equal(status.kind, "ci_status");
	assert.equal(status.overall, "failing");
	assert.equal(requests[1]!.url.searchParams.get("head_sha"), SHA);
	assert.equal(status.workflows.length, 1);
	assert.equal(status.workflows[0].file, "tests.yml");
	assert.deepEqual(status.workflows[0].failedJobs, [
		{
			name: "unit",
			failedSteps: ["Run tests"],
			firstErrors: fencedText(`src/cart.test.ts:42: ${"e".repeat(300)}…`),
		},
	]);

	const runs = await run("read_ci_status", { workflow: "full-suite.yml" });
	assert.equal(runs.kind, "workflow_runs");
	assert.equal(requests.at(-1)!.url.searchParams.get("branch"), "main");
	assert.deepEqual(
		[runs.runs[0].headSha, runs.runs[0].result],
		[SHA, "failure"],
	);
}
// The number of failed workflows, jobs and error reads is capped, so one
// status read cannot fan out without limit.
{
	const { run, requests } = build((url) => {
		const path = url.pathname;
		if (path === `/repos/acme/shop/commits/${SHA.slice(0, 7)}`)
			return { body: SHA };
		if (path === "/repos/acme/shop/actions/runs")
			return {
				body: {
					workflow_runs: Array.from({ length: 30 }, (_, i) => ({
						id: i,
						workflow_id: i,
						name: `W${i}`,
						status: "completed",
						conclusion: "failure",
					})),
				},
			};
		if (path.endsWith("/jobs"))
			return {
				body: {
					jobs: Array.from({ length: 9 }, (_, i) => ({
						id: 100 + i,
						name: `j${i}`,
						conclusion: "failure",
					})),
				},
			};
		// Annotations fail: the job names still come back.
		return { status: 403, body: {} };
	});
	const status = await run("read_ci_status", { sha: SHA.slice(0, 7) });
	assert.equal(status.workflows.length, 20);
	assert.equal(status.truncated, true);
	assert.equal(
		status.workflows.filter((w: { failedJobs?: unknown }) => w.failedJobs)
			.length,
		5,
	);
	assert.equal(status.workflows[0].failedJobs.length, 5);
	assert.equal("firstErrors" in status.workflows[0].failedJobs[0], false);
	assert.equal(
		requests.filter(({ url }) => url.pathname.endsWith("/annotations")).length,
		8,
	);
}

// Only the connected repository can be read. Another organization's tedi has
// its own connection and reaches only its own repository; a tedi without a
// connection reaches nothing.
{
	const { run, requests } = build(() => ({ body: [] }));
	for (const repository of [
		"https://github.com/other/private",
		"acme/shop-internal",
		"https://evil.example/acme/shop/../../x",
	]) {
		const refused = await run("list_repository_commits", { repository });
		assert.match(refused.message, /not connected to this tedi/);
	}
	assert.equal(requests.length, 0);
	const connected = await run("list_repository_commits", {
		repository: "https://github.com/Acme/Shop.git",
	});
	assert.equal(connected.kind, "repository_commits");
	assert.equal(
		requests[0]!.url.href.split("?")[0],
		"https://api.github.com/repos/acme/shop/commits",
	);

	const other = build(() => ({ body: [] }), {
		ok: true,
		owner: "globex",
		repo: "site",
		token: "second-fictional-token",
	});
	assert.equal(
		(await other.run("list_repository_commits", { repository: "acme/shop" }))
			.kind,
		"repository_error",
	);
	await other.run("list_repository_commits", {});
	assert.deepEqual(
		other.requests.map((r) => r.url.pathname),
		["/repos/globex/site/commits"],
	);
	assert.equal(
		new Headers(other.requests[0]!.init.headers).get("authorization"),
		"Bearer second-fictional-token",
	);

	const none = build(() => ({ body: [] }), {
		ok: false,
		error: "no_repo_config",
	});
	for (const [name, input] of [
		["search_repository_code", { query: "cart" }],
		["read_repository_file", { path: "a.ts" }],
		["list_repository_commits", {}],
		["read_repository_commit", { sha: SHA }],
		["read_ci_status", {}],
	] as const)
		assert.match(
			(await none.run(name, input)).message,
			/No repository is connected/,
		);
	assert.equal(none.requests.length, 0);
}

// A redirect cannot carry the token elsewhere or expose the host's reply.
{
	const location = "https://example.test/redirected";
	const { run, requests } = build(() => ({
		status: 302,
		headers: { location },
		body: { message: `host says ${TOKEN}` },
	}));
	const result = await run("read_repository_commit", { sha: SHA });
	assert.match(result.message, /has moved/);
	assert.ok(!JSON.stringify(result).includes(TOKEN));
	assert.ok(!JSON.stringify(result).includes(location));
	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.init.redirect, "manual");
}

// The other ingress channels must also filter out repository reads.
{
	const { tools } = build(() => undefined);
	for (const channel of ["email", "telegram", "widget"] as const) {
		const allowlist = untrustedTurnToolAllowlist(channel);
		assert.deepEqual(
			selectTrustedTurnTools({ trust: "untrusted", full: tools, allowlist }),
			{},
		);
	}
}

// Check availability at the MCP turn boundary, including people-picked tedis.
{
	const probe = (extra: Record<string, unknown> = {}) =>
		mcpFacetTurnProbe({
			platform: { setEpisodeTrace() {} },
		}).prepareMcpFacetTurn({
			...MCP_FACET_TURN_INPUT,
			toolsOnly: true,
			...extra,
		});
	const own = await probe({ sessionKey: "agent:main:chat-7" });
	const untrusted = await probe({ trust: "untrusted" });
	const delegation = {
		workItemId: "3f1c2a1e-0000-4000-8000-000000000001",
		homeRunId: "home-1",
	};
	const delegated = await probe(delegation);
	const picked = {
		...delegation,
		personChatConversationId: "home:os:chat-7",
	};
	const pickedInChat = await probe(picked);
	const pickedUntrusted = await probe({ ...picked, trust: "untrusted" });
	for (const name of NAMES) {
		assert.ok(name in own.tools);
		assert.equal(name in untrusted.tools, false);
		assert.equal(name in delegated.tools, false);
		assert.ok(name in pickedInChat.tools);
		assert.equal(name in pickedUntrusted.tools, false);
	}
}
