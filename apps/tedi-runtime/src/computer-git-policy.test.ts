import assert from "node:assert/strict";
import {
	createGitClient,
	type GitClientFactory,
} from "@cloudflare/computer/git";
import {
	boundGitCliOutput,
	createGovernedComputerGitClient,
	GIT_CLI_LOG_MAX_COUNT,
	GIT_CLI_OUTPUT_MAX_BYTES,
} from "./computer-git-policy";

const calls: Array<Parameters<ReturnType<GitClientFactory>["cli"]>[0]> = [];
let clones = 0;
let stdout = "native result";
let stderr = "";
const factory = createGovernedComputerGitClient((options) => ({
	...createGitClient()(options),
	async cli(input) {
		calls.push(input);
		return { stdout, stderr, exitCode: 0 };
	},
	async clone() {
		clones++;
	},
}));
const client = factory({
	ws: {
		provider() {
			throw new Error("test must not access storage");
		},
	},
});

for (const argv of [
	["clone", "https://example.test/repo"],
	["fetch"],
	["push", "origin"],
	["pull"],
	["-C", "/workspace/repo", "push"],
	["--git-dir=/workspace/repo/.git", "fetch"],
	["submodule", "update", "--init"],
	["log", "--max-count=-1"],
	["log", "-n", "-1"],
	["log", "--max-count"],
	["log", "--max-count=NaN"],
	["-C"],
	["-C", "", "status"],
	["-C", "/a", "-C", "/b", "status"],
	["-C", "/a", "status", ...Array(62).fill("--short")],
]) {
	const result = await client.cli({ argv, cwd: "/workspace/repo" });
	assert.equal(result.exitCode, 126, argv.join(" "));
}
assert.equal(
	calls.length,
	0,
	"denied shell Git commands must never reach the native host CLI",
);
const input = {
	argv: ["log"],
	cwd: "/workspace/repo",
	env: { GIT_AUTHOR_NAME: "Tedi" },
};
const result = await client.cli(input);
assert.deepEqual(result, { stdout: "native result", stderr: "", exitCode: 0 });
assert.deepEqual(calls[0], {
	...input,
	argv: ["log", `--max-count=${GIT_CLI_LOG_MAX_COUNT}`],
});
assert.deepEqual(input.argv, ["log"], "validation must not mutate caller argv");
await client.clone({
	url: "https://example.test/trusted",
	dir: "/workspace/repo",
});
assert.equal(
	clones,
	1,
	"trusted bounded clone API remains available independently of shell CLI",
);
// Put the byte limit inside a multibyte character on both channels.
stdout = "x" + "😀".repeat(GIT_CLI_OUTPUT_MAX_BYTES);
stderr = "x" + "é".repeat(GIT_CLI_OUTPUT_MAX_BYTES);
const bounded = await client.cli({ argv: ["diff"] });
for (const channel of [bounded.stdout, bounded.stderr]) {
	assert.ok(
		new TextEncoder().encode(channel).byteLength <
			GIT_CLI_OUTPUT_MAX_BYTES + 100,
	);
	assert.ok(
		!channel.includes("�"),
		"UTF-8 truncation must preserve complete characters",
	);
	assert.match(channel, /truncated/);
}
assert.equal(
	boundGitCliOutput({ stderr }).outputTruncated,
	true,
	"stderr-only truncation is reported",
);
// Native help must work without touching storage or enabling the command.
const nativeClient = createGovernedComputerGitClient()({
	ws: {
		provider() {
			throw new Error("help must not access storage");
		},
	},
});
for (const argv of [
	["help", "clone"],
	["--help", "cat-file"],
	["-C", "/workspace/repo", "-h", "log"],
]) {
	const help = await nativeClient.cli({ argv });
	assert.equal(help.exitCode, 0);
	assert.ok(help.stdout.includes(`git ${argv.at(-1)}`));
}
assert.equal(
	(await nativeClient.cli({ argv: ["clone", "https://example.test/repo"] }))
		.exitCode,
	126,
	"discovering clone usage must not grant network execution",
);
assert.equal(
	(await nativeClient.cli({ argv: ["help", "unknown-command"] })).exitCode,
	1,
	"unsupported topics preserve the native error",
);
const status = { argv: ["-C", "relative repo", "status"], cwd: "/workspace" };
await client.cli(status);
assert.deepEqual(calls.at(-1), status);
for (const [argv, boundedArgv] of [
	[
		["-C", "/workspace/repo", "log", "--max-count=9999"],
		["-C", "/workspace/repo", "log", "--max-count=100"],
	],
	[
		["log", "--max-count", "9999"],
		["log", "--max-count", "100"],
	],
	[
		["log", "-n9999"],
		["log", "-n100"],
	],
	[
		["log", "-9999"],
		["log", "-100"],
	],
	[
		["log", "-n", "3", "--max-count=9999"],
		["log", "-n", "3", "--max-count=100"],
	],
] as const) {
	await client.cli({ argv: [...argv] });
	assert.deepEqual(calls.at(-1)?.argv, boundedArgv);
}
