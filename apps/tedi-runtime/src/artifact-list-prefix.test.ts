import assert from "node:assert/strict";
import type { ToolExecuteFunction } from "ai";
import type { z } from "zod";
import { createDeliverableArtifactTools } from "./deliverable-artifact-reader";
import type { RuntimeRepositoryHost } from "./runtime-repository";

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
let repoReads = 0;
const files = [
	"reports/a.md",
	"workspace/daily/2026-12-01.md",
	"reports-old.md",
	"private.md",
];
mock.module("./artifacts-git-read", () => ({
	listFilesFromExistingRepoWithStatus: async () => {
		repoReads++;
		return { repoFound: true, cloneOk: true, files };
	},
}));
const commits: Parameters<
	typeof import("./artifacts-git").commitDailyLogs
>[0][] = [];
mock.module("./artifacts-git", () => ({
	commitDailyLogs: async (input: (typeof commits)[number]) => {
		commits.push(input);
		return { commitOid: "artifact-commit" };
	},
}));
const { runtimeRepositoryArtifacts } =
	await import("./runtime-repository-artifacts");

const calls: R2ListOptions[] = [];
const tools = createDeliverableArtifactTools({
	ensureIdentity: async () => {},
	getTediId: () => "tedi-example",
	forConversationId: "",
	getPlatformClient: async () => null,
	bucketName: "test-tedi-artifacts",
	bucket: {
		list: async (input: R2ListOptions) => {
			calls.push(input);
			return { objects: [] };
		},
	} as unknown as R2Bucket,
});
type ListInput = { prefix?: string; limit?: number };
const list = tools.deliverable_list!;
const execute = list.execute as ToolExecuteFunction<
	ListInput,
	unknown,
	unknown
>;
const schema = list.inputSchema as z.ZodType<ListInput>;
const host = {
	ensureIdentity: async () => {},
	state: { tediId: "tedi-example" },
	env: { ARTIFACTS: {}, CF_ACCOUNT_ID: "example-account" },
} as unknown as RuntimeRepositoryHost;
const options = { toolCallId: "prefix-test", messages: [], context: undefined };

for (const prefix of [
	"reports/../private",
	"reports/./a",
	"reports//",
	"a\0b",
	"/",
	"a".repeat(1025),
]) {
	const expected = { ok: false, error: "prefix must be a safe object path" };
	assert.deepEqual(await execute(schema.parse({ prefix }), options), expected);
	assert.deepEqual(
		await runtimeRepositoryArtifacts.listArtifactFilesTool.call(host, {
			prefix,
		}),
		expected,
	);
}
assert.equal(calls.length, 0, "invalid prefixes must not access R2");
assert.equal(repoReads, 0, "invalid prefixes must not access Artifacts/Git");

// A trailing slash keeps the directory boundary: "reports/" must not match
// the sibling "reports-old.md".
for (const [prefix, normalized, expectedFiles] of [
	[undefined, "", ["reports/a.md", "reports-old.md"]],
	["   ", "", ["reports/a.md", "reports-old.md"]],
	[" ///reports ", "reports", ["reports/a.md", "reports-old.md"]],
	[" ///reports/ ", "reports/", ["reports/a.md"]],
] as const) {
	await execute(schema.parse({ prefix, limit: 2 }), options);
	assert.deepEqual(calls.at(-1), {
		prefix: `tedi-example/artifacts/${normalized}`,
		limit: 2,
	});
	const result = (await runtimeRepositoryArtifacts.listArtifactFilesTool.call(
		host,
		{ prefix, limit: 2 },
	)) as { prefix: string; files: string[] };
	assert.equal(result.prefix, normalized);
	assert.deepEqual(result.files, expectedFiles);
}

// A personal tedi that was never shared keeps its earlier daily logs.
for (const alwaysPersonal of [true, false]) {
	const { files: listed } =
		(await runtimeRepositoryArtifacts.listArtifactFilesTool.call(
			{
				...host,
				getPlatformClient: async () => ({
					getMemoryOwnership: async () => ({ alwaysPersonal }),
				}),
			} as unknown as RuntimeRepositoryHost,
			{ prefix: "workspace/" },
		)) as { files: string[] };
	assert.deepEqual(
		listed,
		alwaysPersonal ? ["workspace/daily/2026-12-01.md"] : [],
	);
}

// Oversized writes are refused before any commit. 600k "é" passes the
// character bound in the schema but is 1.2 MB of UTF-8.
const writeHost = {
	...host,
	assertChatTurnActive: async () => {},
	dailyLogWriteLock: Promise.resolve(),
} as unknown as RuntimeRepositoryHost;
assert.deepEqual(
	await runtimeRepositoryArtifacts.writeArtifactFileTool.call(
		writeHost,
		{ path: "state/big.json", content: "é".repeat(600_000) },
		null,
	),
	{ ok: false, error: "content too large" },
);
assert.equal(commits.length, 0, "oversized content must not be committed");

const written = await runtimeRepositoryArtifacts.writeArtifactFileTool.call(
	writeHost,
	{ path: " ///state/note.txt ", content: "é" },
	null,
);
assert.deepEqual(
	[
		(written as { ok: boolean }).ok,
		(written as { bytes: number }).bytes,
		commits.map((commit) => commit.files),
	],
	[true, 2, [[{ path: "state/note.txt", content: "é" }]]],
);
