import { afterAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	main,
	READER_DEADLINE_MS,
	redactDiagnostic,
	REQUIRED_PROJECTION_ENDPOINTS,
	toolSchemaPageSelect,
	type ReaderChild,
	type ReaderIo,
	type ReaderTools,
} from "./sync-tool-schemas.ts";
import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import {
	zodToToolInputJsonSchema,
	zodToStructuredOutputJsonSchema,
} from "@tedix/api-contract/utils/tool-json-schema";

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
	finish(
		out: string | Uint8Array,
		err: string | Uint8Array = "",
		code: number | null = 0,
		signal: string | null = null,
	) {
		this.stdout.end(out);
		this.stderr.end(err);
		setImmediate(() => this.emit("close", code, signal));
	}
}
const FIRST_PAGE = toolSchemaPageSelect(null);
const report = (results: unknown[]) =>
	JSON.stringify([{ success: true, results, meta: { changes: 0 } }]);
function fixture(
	run: (child: Child, argv: readonly string[], index: number) => void = (c) =>
		c.finish(report([])),
) {
	let clock = 0;
	const commands: readonly string[][] = [];
	const mutableCommands = commands as string[][];
	const children: Child[] = [],
		kills: string[] = [],
		logs: string[] = [],
		errors: string[] = [];
	const timers = new Set<() => void>();
	const io: ReaderIo = {
		platform: "darwin",
		now: () => clock,
		setTimer: (cb) => {
			timers.add(cb);
			return cb;
		},
		clearTimer: (cb) => {
			timers.delete(cb as () => void);
		},
		resolveTools: () => tools,
		spawn: (argv) => {
			mutableCommands.push([...argv]);
			const c = new Child();
			children.push(c);
			queueMicrotask(() =>
				argv.length === 2 && argv[1] === "--version"
					? c.finish("v26.6.0\n")
					: run(c, argv, children.length - 1),
			);
			return c;
		},
		killGroup: (pid, signal) => {
			kills.push(`${pid}:${signal}`);
		},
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
		commands,
		children,
		kills,
		logs,
		errors,
		timers,
		advance: (ms: number) => {
			clock += ms;
		},
		timeout: () => {
			for (const f of timers) f();
		},
	};
}
function row(endpoint: string, id = "fiction-tool") {
	const proc = resolveContractEndpoint(endpoint);
	if (!proc) throw Error("fixture endpoint absent");
	return {
		id: `fiction-row-${id}`,
		tool_id: id,
		tool_type_id: "rpc",
		schema_dialect: "json-schema-2020-12",
		input_schema: JSON.stringify(zodToToolInputJsonSchema(proc.inputSchema)),
		output_schema: JSON.stringify(
			zodToStructuredOutputJsonSchema(proc.outputSchema),
		),
		endpoint,
		has_more: 0,
	};
}

describe("real registry and owning main", () => {
	test("a refused apply write is not retried and claims no rollback or completion", async () => {
		const rows = ["a", "b"].map((id) => ({
			...row(REQUIRED_PROJECTION_ENDPOINTS[0], id),
			endpoint: "fiction/missing",
		}));
		const f = fixture((c, a, i) =>
			c.finish(
				report(a.at(-1) === FIRST_PAGE ? rows : []),
				`write failed with ${FICTION_TOKEN}`,
				i === 3 ? 1 : 0,
			),
		);
		expect(await main(["--apply", "--only=a,b"], f.io)).toBe(1);
		expect(f.commands).toHaveLength(4);
		expect(f.logs.join("\n")).not.toContain("Apply complete");
		const printed = f.errors.join("\n");
		expect(printed).toContain("exited with code 1");
		expect(printed).toContain(
			"write failed with [redacted CLOUDFLARE_API_TOKEN]",
		);
		expect(printed).not.toContain(FICTION_TOKEN);
	});

	test("an apply write that hits fetch failed is retried and completes", async () => {
		const stale = {
			...row(REQUIRED_PROJECTION_ENDPOINTS[0], "a"),
			endpoint: "fiction/missing",
		};
		const f = fixture((c, a, i) =>
			i === 2
				? c.finish(JSON.stringify({ error: { text: "fetch failed" } }), "", 1)
				: c.finish(report(a.at(-1) === FIRST_PAGE ? [stale] : [])),
		);
		f.io.setTimer = ((setTimer) => (cb: () => void, ms: number) => {
			if (ms >= READER_DEADLINE_MS) return setTimer(cb, ms);
			queueMicrotask(cb);
		})(f.io.setTimer);
		expect(await main(["--apply", "--only=a"], f.io)).toBe(0);
		expect(f.commands).toHaveLength(4);
		expect(f.commands[3]!.at(-1)).toBe(f.commands[2]!.at(-1));
		expect(f.logs.join("\n")).toContain("Apply complete");
	});
});

describe("diagnosable refusals", () => {
	test("D1 calls retry only transient network failures, up to 3 times", async () => {
		const FETCH_FAILED = JSON.stringify({ error: { text: "fetch failed" } });
		const run = async (failures: number, out = FETCH_FAILED) => {
			const f = fixture((c, _a, i) =>
				i <= failures
					? c.finish(out, "D1 transport error: ETIMEDOUT\n", 1)
					: c.finish(report([])),
			);
			const setTimer = f.io.setTimer;
			const waits: number[] = [];
			// Backoff waits fire at once; the child deadline timer stays held.
			f.io.setTimer = (cb, ms) => {
				if (ms >= READER_DEADLINE_MS) return setTimer(cb, ms);
				waits.push(ms);
				queueMicrotask(cb);
			};
			return { code: await main(["--check", "--only=x"], f.io), f, waits };
		};
		const recovered = await run(2);
		expect(recovered.code).toBe(0);
		expect(recovered.f.commands).toHaveLength(4);
		const exhausted = await run(9);
		expect(exhausted.code).toBe(1);
		expect(exhausted.f.commands).toHaveLength(5);
		// A blip of several seconds is outlasted, and the total stays in the deadline.
		expect(exhausted.waits).toHaveLength(3);
		const total = exhausted.waits.reduce((a, b) => a + b, 0);
		expect(total).toBeGreaterThanOrEqual(17_000);
		expect(total).toBeLessThan(READER_DEADLINE_MS / 2);
		expect(exhausted.f.errors[0]).toBe(
			"Schema reader refused: child status or incomplete streams.",
		);
		expect(exhausted.f.errors[1]).toContain("D1 transport error: ETIMEDOUT");
		const sqlError = await run(9, '{"error":{"text":"no such table"}}');
		expect(sqlError.code).toBe(1);
		expect(sqlError.f.commands).toHaveLength(2);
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

	test("redaction masks secret-named env values, keeps the tail", () => {
		expect(
			redactDiagnostic("a CF_DEPLOY_TOKEN=abcdefgh123 b", {
				CF_DEPLOY_TOKEN: "abcdefgh123",
				HOME: "/home/fiction",
				SHORT_TOKEN: "abc",
			}),
		).toBe("a CF_DEPLOY_TOKEN=[redacted CF_DEPLOY_TOKEN] b");
		expect(redactDiagnostic("0123456789", {}, 4)).toBe("…6789");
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
