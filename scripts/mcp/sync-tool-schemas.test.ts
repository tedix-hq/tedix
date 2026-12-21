import { afterAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "./sync-tool-schemas.ts";
import {
	READER_DEADLINE_MS,
	type ReaderChild,
	type ReaderIo,
	type ReaderTools,
} from "./tool-schema-reader-support.ts";

const FICTION_TOKEN = "fiction-cloudflare-token-0123456789";
const tools: ReaderTools = {
	node: "/fiction/node",
	wrangler: "/fiction/wrangler/bin/wrangler.js",
	config: "/fiction/apps/api/wrangler.jsonc",
};
class Child extends EventEmitter implements ReaderChild {
	pid: number | undefined = 912345;
	stdout = new PassThrough();
	stderr = new PassThrough();
	finish(out: string, err = "", code = 0) {
		this.stdout.end(out);
		this.stderr.end(err);
		setImmediate(() => this.emit("close", code, null));
	}
}
const report = (results: unknown[] = []) =>
	JSON.stringify([{ success: true, results }]);
const FETCH_FAILED = '{"error":{"text":"fetch failed"}}';

function fixture(run: (child: Child, index: number) => void) {
	const statements: string[] = [];
	const logs: string[] = [];
	const errors: string[] = [];
	let backoffMs = 0;
	const io: ReaderIo = {
		platform: "darwin",
		now: () => 0,
		setTimer: (cb, ms) => {
			// Run retry waits immediately; the child deadline stays pending.
			if (ms < READER_DEADLINE_MS) {
				backoffMs += ms;
				queueMicrotask(cb);
			}
		},
		clearTimer: () => {},
		resolveTools: () => tools,
		spawn: (argv) => {
			const child = new Child();
			if (argv[1] === "--version") {
				queueMicrotask(() => child.finish("v26.6.0\n"));
			} else {
				const index = statements.length;
				statements.push(argv.at(-1)!);
				queueMicrotask(() => run(child, index));
			}
			return child;
		},
		killGroup: () => {},
		log: (line) => logs.push(line),
		error: (line) => errors.push(line),
		env: {
			CLOUDFLARE_API_TOKEN: FICTION_TOKEN,
			PATH: "/fiction/bin",
			TEDIX_D1_ACTOR: "test:sync-tool-schemas",
			TEDIX_D1_AUDIT_LOG: "/dev/null",
		},
	};
	return {
		io,
		statements,
		logs,
		errors,
		get backoffMs() {
			return backoffMs;
		},
	};
}

function row(id: string, endpoint: string) {
	return {
		id: `fiction-row-${id}`,
		tool_id: id,
		tool_type_id: "rpc",
		schema_dialect: "json-schema-2020-12",
		input_schema: "{}",
		output_schema: "{}",
		endpoint,
		has_more: 0,
	};
}

describe("schema repair", () => {
	test("a permanent write failure stops a partial repair without claiming completion", async () => {
		const rows = ["a", "b", "c"].map((id) => row(id, "fiction/missing"));
		const f = fixture((child, index) =>
			index === 2
				? child.finish(
						'{"error":{"text":"no such table"}}',
						`${"x".repeat(10_000)}\nD1 transport error: ETIMEDOUT\nwrite refused for ${FICTION_TOKEN}`,
						1,
					)
				: child.finish(report(index === 0 ? rows : [])),
		);
		expect(await main(["--apply", "--only=a,b,c"], f.io)).toBe(1);
		expect(f.statements.slice(1)).toEqual([
			expect.stringContaining(
				"DELETE FROM app_tools WHERE id = 'fiction-row-a'",
			),
			expect.stringContaining(
				"DELETE FROM app_tools WHERE id = 'fiction-row-b'",
			),
		]);
		expect(f.logs.join("\n")).not.toContain("Apply complete");
		const printed = f.errors.join("\n");
		expect(printed).toContain("exited with code 1");
		expect(printed).toContain("no such table");
		expect(printed).toContain("write refused");
		expect(printed).not.toContain(FICTION_TOKEN);
		expect(printed.length).toBeLessThan(10_000);
	});

	test("a transient write failure retries the same repair and completes", async () => {
		const rows = [row("a", "workflows/listDefinitions")];
		const f = fixture((child, index) =>
			index === 1
				? child.finish(FETCH_FAILED, "", 1)
				: child.finish(report(index === 0 ? rows : [])),
		);
		expect(await main(["--apply", "--only=a"], f.io)).toBe(0);
		const [, firstWrite, retriedWrite, outputWrite] = f.statements;
		expect(firstWrite).toContain("UPDATE app_tools SET input_schema =");
		expect(retriedWrite).toBe(firstWrite);
		expect(outputWrite).toContain("UPDATE app_tools SET output_schema =");
		expect(f.statements).toHaveLength(4);
	});
});

describe("diagnosable refusals", () => {
	test("transient read failures stop after three retries and print the transport cause", async () => {
		const f = fixture((child) =>
			child.finish(FETCH_FAILED, "D1 transport error: ETIMEDOUT\n", 1),
		);
		expect(await main(["--check", "--only=x"], f.io)).toBe(1);
		expect(f.statements).toHaveLength(4);
		// Outlast a several-second blip without spending most of the reader deadline.
		expect(f.backoffMs).toBeGreaterThanOrEqual(17_000);
		expect(f.backoffMs).toBeLessThan(READER_DEADLINE_MS / 2);
		expect(f.errors.join("\n")).toContain("D1 transport error: ETIMEDOUT");
	});

	test("the D1 preload prints only allowlisted transport codes to stderr", () => {
		const result = spawnSync(
			"node",
			[
				"--require",
				fileURLToPath(
					new URL("./d1-transport-diagnostic.cjs", import.meta.url),
				),
				"-e",
				`
					const { channel } = require("node:diagnostics_channel");
					const request = {
						method: "POST",
						path: "/client/v4/accounts/fiction-account/d1/database/fiction-database/query",
						headers: ["authorization", "Bearer fiction-token"],
					};
					const errors = channel("undici:request:error");
					const error = Object.assign(new AggregateError([], "private address"), {
						code: "ETIMEDOUT",
					});
					errors.publish({ request: { ...request, path: "/unrelated" }, error });
					errors.publish({ request, error });
					errors.publish({ request, error: { code: "fiction-token" } });
				`,
			],
			{ encoding: "utf8", timeout: 5_000 },
		);
		expect(result.status).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe(
			"D1 transport error: ETIMEDOUT\nD1 transport error: unknown\n",
		);
	});

	const emptyPath = mkdtempSync(join(tmpdir(), "sync-tool-schemas-path-"));
	// No node on PATH: the reader must refuse with a printed cause, not exit
	// quietly. Read-only and offline: refusal precedes any Wrangler call.
	const realScriptResult = spawnSync(
		process.execPath,
		[
			fileURLToPath(new URL("./sync-tool-schemas.ts", import.meta.url)),
			"--check",
		],
		{
			cwd: fileURLToPath(new URL("../../apps/api/", import.meta.url)),
			env: { PATH: emptyPath, HOME: emptyPath },
			encoding: "utf8",
			timeout: 20_000,
		},
	);
	afterAll(() => rmSync(emptyPath, { recursive: true, force: true }));

	test("the real script, run the way deploy runs it, never fails silently", () => {
		expect(realScriptResult.status).toBe(1);
		expect(realScriptResult.stderr).toContain(
			"Schema reader refused: installed tools.",
		);
		expect(realScriptResult.stderr).toMatch(/Cause: failed check: /);
	});
});
