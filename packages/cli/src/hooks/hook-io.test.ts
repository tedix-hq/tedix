import { describe, expect, test } from "bun:test";
import { DispatchReadTrace } from "../dispatch-read-trace";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentContext, runAgentContext } from "../agent-context";
import { writeWorkspaceCredentials } from "../credential-store";
import {
	cliRead,
	readJsonChild,
	HOOK_READ_STDERR_TAIL,
	HOOK_READ_STDOUT_LIMIT,
	unattendedRun,
	readOrganizationContext,
	ORGANIZATION_PROBE,
} from "./hook-io";
const run = (source: string, timeout = 1000) =>
	readJsonChild(process.execPath, ["-e", source], timeout);

async function probeProcessGroups(): Promise<{
	detached?: string;
	signal?: string;
}> {
	if (process.platform === "win32")
		return { signal: "Windows has no POSIX process groups" };
	const unavailable = (error: unknown) => {
		const code = (error as NodeJS.ErrnoException).code;
		return ["EACCES", "EINVAL", "ENOSYS", "ENOTSUP", "EPERM"].includes(
			code ?? "",
		)
			? code
			: undefined;
	};
	const grandchildSource =
		"process.stdout.write(process.pid+'\\n');await Bun.sleep(1500)";
	const leaderSource = `const {spawn}=require('node:child_process');const g=spawn(process.execPath,['-e',${JSON.stringify(grandchildSource)}],{stdio:['ignore','inherit','ignore']});g.on('spawn',()=>process.exit(0));g.on('error',()=>process.exit(1));`;
	let leader: ReturnType<typeof spawn> | undefined;
	let grandchildPid = 0;
	try {
		leader = spawn(process.execPath, ["-e", leaderSource], {
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		await once(leader, "spawn");
	} catch (error) {
		const code = unavailable(error);
		if (!code) throw error;
		return { detached: `detached process creation unavailable (${code})` };
	}
	try {
		const pidLine = new Promise<number>((resolve, reject) => {
			let output = "";
			leader!.stdout!.setEncoding("utf8");
			leader!.stdout!.on("data", (chunk: string) => {
				output += chunk;
				const newline = output.indexOf("\n");
				if (newline !== -1) resolve(Number(output.slice(0, newline)));
			});
			leader!.stdout!.once("error", reject);
			leader!.stdout!.once("end", () =>
				reject(new Error("probe grandchild exited before reporting its PID")),
			);
		});
		const [reportedPid, [exitCode]] = await Promise.all([
			pidLine,
			once(leader, "exit") as Promise<[number | null, NodeJS.Signals | null]>,
		]);
		grandchildPid = reportedPid;
		if (
			exitCode !== 0 ||
			!Number.isSafeInteger(grandchildPid) ||
			grandchildPid <= 0
		)
			throw new Error("probe leader failed to start inherited grandchild");
		const closed = once(leader.stdout!, "close");
		try {
			process.kill(-leader.pid!, "SIGKILL");
		} catch (error) {
			closed.catch(() => {});
			const code = unavailable(error);
			if (code)
				return { signal: `process-group signals unavailable (${code})` };
			if ((error as NodeJS.ErrnoException).code === "ESRCH")
				return {
					signal:
						"inherited process group unavailable after leader exit (ESRCH)",
				};
			throw error;
		}
		const settled = await Promise.race([
			closed.then(() => true),
			Bun.sleep(500).then(() => false),
		]);
		if (!settled)
			return {
				signal: "process-group SIGKILL did not reach inherited child",
			};
		return {};
	} finally {
		leader.stdout?.destroy();
		leader.unref();
		try {
			leader.kill("SIGKILL");
		} catch {}
		if (grandchildPid > 0) {
			try {
				process.kill(grandchildPid, "SIGKILL");
			} catch {}
		}
	}
}

const processGroups = await probeProcessGroups();
const describeCollector = describe.skipIf(Boolean(processGroups.detached));
const detachedTest = test.skipIf(Boolean(processGroups.detached));
if (processGroups.detached)
	console.warn(`hook-io subprocess tests skipped: ${processGroups.detached}`);
else if (processGroups.signal)
	console.warn(`hook-io process-group test skipped: ${processGroups.signal}`);

describe("local context reads", () => {
	test("organization reads preserve the selected gateway without Code Mode", async () => {
		const organizationId = "11111111-1111-4111-8111-111111111111";
		const nativeContext = {
			version: 1,
			surface: "mcp-gateway",
			appId: "fixture",
			appSlug: "fixture",
			organizationId,
			actor: { authType: "oauth" },
			nativeTransportAvailable: false,
		};
		const command = ["-w", "connect", "--organization", "org_fixture"];
		for (const response of [
			{ structuredContent: { nativeContext } },
			{ content: [{ type: "text", text: JSON.stringify({ nativeContext }) }] },
		]) {
			const calls: string[][] = [];
			const context = await readOrganizationContext(
				async (args) => {
					calls.push(args);
					return response;
				},
				command,
				1000,
			);
			expect(context).toEqual({ organizationId });
			expect(calls).toEqual([
				[
					...command,
					"mcp",
					"call",
					"tools/call",
					"--params",
					ORGANIZATION_PROBE,
				],
			]);
			expect(calls[0]).not.toContain("code");
		}
		for (const response of [
			{ structuredContent: {} },
			{ structuredContent: { nativeContext: null } },
			{
				structuredContent: {
					nativeContext: { ...nativeContext, organizationId: "org_fixture" },
				},
			},
			{
				structuredContent: {
					nativeContext: { ...nativeContext, actor: { authType: "anonymous" } },
				},
			},
			{ isError: true, content: [{ type: "text", text: "Forbidden" }] },
		]) {
			await expect(
				readOrganizationContext(async () => response, command, 1000),
			).rejects.toThrow();
		}
	});

	test("the supervisor command resolves its default and exact session without a child", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-local-read-"));
		// A session launched for Tedix work exports its workspace and organization.
		const keys = ["TEDIX_CONFIG_DIR", "TEDIX_WORKSPACE", "TEDIX_ORGANIZATION"];
		const previous = keys.map((key) => process.env[key]);
		const sessionId = "11111111-1111-4111-8111-111111111111";
		try {
			delete process.env.TEDIX_WORKSPACE;
			delete process.env.TEDIX_ORGANIZATION;
			process.env.TEDIX_CONFIG_DIR = dir;
			writeWorkspaceCredentials(
				"fixture",
				{
					loginId: "fixture-owner",
					org: "org_fixture",
					mcpUrl: "https://fixture.example.invalid/mcp",
				},
				{ configDir: dir },
			);
			runAgentContext(
				["set-default-organization", "fixture", "--workspace", "fixture"],
				{ cwd: dir, configDir: dir, env: {} },
			);
			const expected = resolveAgentContext({
				cwd: dir,
				allowDefault: true,
				sessionId,
			});
			expect(expected.status).toBe("bound");
			// A child read rejects a zero deadline, so success proves local routing.
			expect(
				await cliRead(
					[
						"setup",
						"agents",
						"context",
						"show",
						"--json",
						"--allow-default",
						"--session",
						sessionId,
					],
					0,
					undefined,
					{ cwd: dir },
				),
			).toEqual(JSON.parse(JSON.stringify(expected)));
			expect(
				await cliRead(
					[
						"setup",
						"agents",
						"context",
						"show",
						"--json",
						"--session",
						sessionId,
					],
					0,
					undefined,
					{ cwd: dir },
				),
			).toEqual({ status: "unbound" });
			await expect(
				cliRead(
					[
						"setup",
						"agents",
						"context",
						"show",
						"--json",
						"--allow-default",
						"--unknown",
					],
					0,
				),
			).rejects.toThrow("Invalid CLI read timeout");
		} finally {
			keys.forEach((key, i) => {
				if (previous[i] === undefined) delete process.env[key];
				else process.env[key] = previous[i];
			});
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
const collectorTitle =
	"owning raw hook child collector" +
	(processGroups.detached ? ` (${processGroups.detached})` : "");
describeCollector(collectorTitle, () => {
	test("streamed split UTF-8 decodes only after complete bounded raw output", async () => {
		expect(
			await run(
				`const b=Buffer.from(JSON.stringify({text:'é😀'}));process.stdout.write(b.subarray(0,11));setTimeout(()=>process.stdout.end(b.subarray(11)),10);`,
			),
		).toEqual({ text: "é😀" });
	});
	test("exact raw boundary succeeds, overflowing child refuses before publication", async () => {
		const n = HOOK_READ_STDOUT_LIMIT - 8;
		expect(
			(await run(`process.stdout.write('{"x":"'+'a'.repeat(${n})+'"}');`, 3000))
				.x.length,
		).toBe(n);
		await expect(
			run(
				`process.stdout.write(Buffer.alloc(${HOOK_READ_STDOUT_LIMIT + 1},32));`,
				3000,
			),
		).rejects.toThrow("byte limit");
	});
	test("original deadline settles while a child ignoring TERM is still open", async () => {
		const t = performance.now();
		await expect(
			run(`process.on('SIGTERM',()=>{});await Bun.sleep(1000);`, 60),
		).rejects.toThrow("deadline");
		expect(performance.now() - t).toBeLessThan(600);
	});
	test("a read queued behind a shared wait gets grace up to its ceiling", async () => {
		// Answers after 250 ms, past its 60 ms deadline, while grace holds.
		const slow = `setTimeout(()=>process.stdout.write('{"ok":true}'),250);`;
		let asked = 0;
		expect(
			await readJsonChild(process.execPath, ["-e", slow], 60, undefined, {
				deadlineGraceMs: () => (++asked, 100),
				maxTimeoutMs: 2000,
			}),
		).toEqual({ ok: true });
		expect(asked).toBeGreaterThan(0);
		const t = performance.now();
		await expect(
			readJsonChild(
				process.execPath,
				["-e", "await Bun.sleep(2000);"],
				60,
				undefined,
				{ deadlineGraceMs: () => 10_000, maxTimeoutMs: 300 },
			),
		).rejects.toThrow("deadline");
		expect(performance.now() - t).toBeLessThan(1500);
		await expect(
			readJsonChild(process.execPath, ["-e", slow], 60, undefined, {
				deadlineGraceMs: () => 0,
				maxTimeoutMs: 2000,
			}),
		).rejects.toThrow("deadline");
	});
	test("dispatcher reads retain structured exit-2 diagnostics without accepting error output as success", async () => {
		const source = `process.stdout.write(JSON.stringify({error:{code:'BAD_REQUEST',message:'No verified executor session'}}));process.exitCode=2;`;
		await expect(
			readJsonChild(process.execPath, ["-e", source], 1000, undefined, {
				includeErrorMessage: true,
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining(
				'"message":"No verified executor session"',
			),
		});
		await expect(run(source)).rejects.toThrow("Tedix CLI read failed (exit 2)");
		await expect(
			readJsonChild(
				process.execPath,
				[
					"-e",
					`process.stdout.write('arbitrary output');process.stderr.write('bounded stderr');process.exitCode=2;`,
				],
				1000,
				undefined,
				{ includeErrorMessage: true },
			),
		).rejects.toThrow("bounded stderr");
	});
	test("nonzero, malformed UTF8, malformed JSON and nonobject outputs refuse", async () => {
		for (const source of [
			`process.stdout.write('{}');process.exitCode=2;`,
			`process.stdout.write(Buffer.from([255]));`,
			`process.stdout.write('{');`,
			`process.stdout.write('[]');`,
		])
			await expect(run(source)).rejects.toThrow();
	});
	test("late output from withdrawn child cannot settle success", async () => {
		await expect(
			run(
				`const respond=()=>process.stdout.write('{}');process.on('SIGTERM',respond);setTimeout(respond,250);`,
				60,
			),
		).rejects.toThrow("deadline");
	});
	test.skipIf(Boolean(processGroups.signal))(
		"deadline kills the inherited group after the immediate parent closes" +
			(processGroups.signal ? ` (${processGroups.signal})` : ""),
		async () => {
			let connection: Socket | undefined;
			let parentExited = false;
			let parentClosed = false;
			let readyAtDeadline = false;
			const disconnected = Promise.withResolvers<boolean>();
			const server = createServer((socket) => {
				connection = socket;
				socket.on("error", () => disconnected.resolve(false));
				socket.once("end", () => disconnected.resolve(parentClosed));
			});
			const trace = new DispatchReadTrace(
				{
					callId: crypto.randomUUID(),
					operation: "test",
					queuedAt: Date.now(),
					cooldownUntil: 0,
				},
				() => {},
			);
			trace.mark = (phase) => {
				if (phase === "exitObservedAt") parentExited = true;
				if (phase === "closeObservedAt") parentClosed = true;
			};
			try {
				server.listen(0, "127.0.0.1");
				await once(server, "listening");
				const { port } = server.address() as AddressInfo;
				// Inherited stdout keeps the read open after the parent exits. The
				// separate socket proves the grandchild died even if its PID is unreaped.
				const grandchild = `
					const { createConnection } = require("node:net");
					process.on("SIGTERM", () => {});
					createConnection(${port}, "127.0.0.1").on("close", () => process.exit(0));
				`;
				const parent = `
					const { spawn } = require("node:child_process");
					const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}],
						{ stdio: ["ignore", "inherit", "ignore"] });
					child.once("spawn", () => process.exit(0));
				`;
				await expect(
					readJsonChild(process.execPath, ["-e", parent], 25, undefined, {
						trace,
						// Allow fixture startup without racing two Bun processes.
						maxTimeoutMs: 5000,
						deadlineGraceMs: () => {
							readyAtDeadline = parentExited && !!connection;
							return readyAtDeadline ? 0 : 25;
						},
					}),
				).rejects.toThrow("deadline");
				expect(readyAtDeadline).toBe(true);
				expect(
					await Promise.race([
						disconnected.promise,
						Bun.sleep(3000).then(() => false),
					]),
					"grandchild socket must reach EOF after the collector closes the parent",
				).toBe(true);
			} finally {
				connection?.destroy();
				server.close();
				trace.continued();
			}
		},
		10_000,
	);

	test("the child runs in the given directory while this process stays put", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-read-cwd-"));
		const home = process.cwd();
		try {
			expect(
				await readJsonChild(
					process.execPath,
					["-e", `process.stdout.write(JSON.stringify({cwd:process.cwd()}))`],
					1000,
					undefined,
					{ cwd: dir },
				),
			).toEqual({ cwd: realpathSync(dir) });
			expect(process.cwd()).toBe(home);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failing child reports its exit code and the tail of its stderr", async () => {
		await expect(
			run(
				`process.stderr.write('x'.repeat(400)+' Error: not signed in\\n');process.exit(3);`,
			),
		).rejects.toThrow(
			new RegExp(
				`^Tedix CLI read failed \\(exit 3\\): x{${HOOK_READ_STDERR_TAIL - " Error: not signed in\n".length}} Error: not signed in$`,
			),
		);
		await expect(run(`process.kill(process.pid,'SIGKILL')`)).rejects.toThrow(
			"Tedix CLI read failed (signal SIGKILL)",
		);
		await expect(
			readJsonChild(join(tmpdir(), "tedix-no-such-binary"), [], 1000),
		).rejects.toThrow(/^Tedix CLI read failed \(.*ENOENT.*\)$/);
	});

	test("stdin stays outside argv and production stream returns its JSON", async () => {
		expect(
			await readJsonChild(
				process.execPath,
				[
					"-e",
					`let x='';process.stdin.on('data',v=>x+=v);process.stdin.on('end',()=>process.stdout.write(x));`,
				],
				1000,
				'{"ok":true}',
			),
		).toEqual({ ok: true });
	});
});

describe("unattendedRun", () => {
	test("claude -p and codex exec are unattended; interactive runs are not", () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-unattended-"));
		try {
			const rollout = (source: unknown, originator = "codex_exec") => {
				const path = join(
					dir,
					`rollout-${JSON.stringify(source).length}.jsonl`,
				);
				writeFileSync(
					path,
					`${JSON.stringify({ type: "session_meta", payload: { id: "x", originator, source, base_instructions: { text: "y".repeat(20_000) } } })}\n{"type":"event"}\n`,
				);
				return path;
			};
			const codex = (transcript_path: unknown) => ({
				turn_id: "turn-1",
				transcript_path,
			});
			expect(unattendedRun({}, { CLAUDE_CODE_SESSION_ATTENDED: "0" })).toBe(
				true,
			);
			expect(unattendedRun({}, { CLAUDE_CODE_SESSION_ATTENDED: "1" })).toBe(
				false,
			);
			// A background session is attended; a run it launched is not.
			const session_id = "aaaaaaaa-0000-4000-8000-000000000001";
			const background = {
				CLAUDE_CODE_SESSION_ATTENDED: "0",
				CLAUDE_JOB_DIR: "/h/.claude/jobs/aaaaaaaa",
			};
			expect(unattendedRun({ session_id }, background)).toBe(false);
			expect(
				unattendedRun(
					{ session_id: "bbbbbbbb-0000-4000-8000-000000000002" },
					background,
				),
			).toBe(true);
			expect(
				unattendedRun(
					{ session_id },
					{ ...background, CLAUDE_JOB_DIR: "/h/.claude/jobs/" },
				),
			).toBe(true);
			expect(unattendedRun(codex(rollout("exec")), {})).toBe(true);
			expect(unattendedRun(codex(rollout("cli")), {})).toBe(false);
			expect(unattendedRun(codex(rollout("vscode")), {})).toBe(false);
			expect(
				unattendedRun(codex(rollout("vscode", "tedix-lane-dispatcher")), {}),
			).toBe(true);
			// A Codex side thread names no transcript, or its parent's rollout.
			expect(unattendedRun(codex(null), {})).toBe(true);
			expect(
				unattendedRun(
					{ ...codex("/h/rollout-2026-x-parent.jsonl"), session_id: "fork" },
					{},
				),
			).toBe(true);
			expect(unattendedRun(codex(rollout({ subagent: "x" })), {})).toBe(false);
			// Not Codex, missing or unreadable transcripts: attended.
			expect(unattendedRun({ transcript_path: rollout("exec") }, {})).toBe(
				false,
			);
			expect(unattendedRun(codex(join(dir, "missing.jsonl")), {})).toBe(false);
			expect(unattendedRun(codex("relative.jsonl"), {})).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

const dispatchPhases =
	"dispatch read phases separate child delay from blocked parent consumption" +
	(processGroups.detached ? ` (${processGroups.detached})` : "");
detachedTest(dispatchPhases, async () => {
	const directory = mkdtempSync(join(tmpdir(), "dispatch-phases-"));
	const capture = async (childDelay: number, parentDelay: number) => {
		let record: Record<string, any> = {};
		const trace = new DispatchReadTrace(
			{
				callId: crypto.randomUUID(),
				operation: "work.get",
				queuedAt: Date.now() - 200,
				cooldownUntil: 0,
			},
			(value) => {
				record = value;
			},
		);
		const stderr = trace.stderr.bind(trace);
		let blocked = false;
		trace.stderr = (chunk) => {
			stderr(chunk);
			if (parentDelay && !blocked && chunk.includes("http-sent")) {
				blocked = true;
				Atomics.wait(
					new Int32Array(new SharedArrayBuffer(4)),
					0,
					0,
					parentDelay,
				);
			}
		};
		const source = `
			import { gatewayTrafficFetch } from ${JSON.stringify(new URL("../gateway-traffic.ts", import.meta.url).pathname)};
			import { emitDispatchReadPhase } from ${JSON.stringify(new URL("../dispatch-read-trace.ts", import.meta.url).pathname)};
			const fetcher = gatewayTrafficFetch(async () => {
				await Bun.sleep(${childDelay});
				return new Response("private-body", { headers: { "x-request-id": "gateway-fixture" } });
			}, "dispatcher", { directory: ${JSON.stringify(directory)} });
			await fetcher("https://fixture.invalid/mcp", {headers:{"x-trace-id":"11111111-1111-4111-8111-111111111111",Authorization:"secret-token"},body:"private-work"});
			emitDispatchReadPhase("native-response", {requestId:"native-fixture"});
			console.log(JSON.stringify({ok:true}));
		`;
		try {
			expect(
				await readJsonChild(process.execPath, ["-e", source], 3000, undefined, {
					trace,
				}),
			).toEqual({ ok: true });
		} finally {
			trace.continued();
		}
		return record;
	};
	try {
		const normal = await capture(10, 0);
		const child = await capture(400, 0);
		const parent = await capture(100, 700);
		const phase = (record: Record<string, any>, name: string) =>
			record.http.find((row: any) => row.phase === name);
		for (const record of [normal, child, parent]) {
			expect(record.startedAt - record.queuedAt).toBeGreaterThanOrEqual(200);
			expect(record.closeObservedAt).toBeLessThanOrEqual(record.continuedAt);
			expect(phase(record, "http-headers").gatewayRequestId).toBe(
				"gateway-fixture",
			);
			expect(phase(record, "http-sent").traceId).toBe(
				"11111111-1111-4111-8111-111111111111",
			);
			expect(JSON.stringify(record)).not.toMatch(
				/secret-token|private-body|private-work|Authorization/,
			);
		}
		expect(
			phase(child, "http-headers").at - phase(child, "http-sent").at,
		).toBeGreaterThanOrEqual(350);
		expect(
			phase(normal, "http-headers").at - phase(normal, "http-sent").at,
		).toBeLessThan(300);
		expect(
			phase(parent, "native-response").observedAt -
				phase(parent, "native-response").at,
		).toBeGreaterThan(400);
		expect(parent.maxEventLoopLagMs).toBeGreaterThan(400);
		expect(child.maxEventLoopLagMs).toBeLessThan(300);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("dispatch diagnostics discard foreign, oversized and secret-bearing stderr fields", () => {
	let record: Record<string, any> = {};
	const trace = new DispatchReadTrace(
		{
			callId: crypto.randomUUID(),
			operation: "work.get",
			queuedAt: Date.now(),
			cooldownUntil: 0,
		},
		(value) => {
			record = value;
		},
	);
	try {
		const row = (readId: string) =>
			`tedix-dispatch-phase ${JSON.stringify({ readId, phase: "http-headers", at: Date.now(), gatewayRequestId: "gateway-fixture", traceId: "secret token", body: "private-work", authorization: "secret-token" })}\n`;
		trace.stderr(Buffer.from("x".repeat(4096)));
		trace.stderr(Buffer.from("secret-token\n" + row(crypto.randomUUID())));
		const valid = row(trace.id);
		trace.stderr(Buffer.from(valid.slice(0, 30)));
		trace.stderr(Buffer.from(valid.slice(30)));
		for (let i = 0; i < 20; i++) trace.stderr(Buffer.from(valid));
	} finally {
		trace.settled();
		trace.continued();
	}
	expect(record.http).toHaveLength(12);
	expect(record.http[0].gatewayRequestId).toBe("gateway-fixture");
	expect(JSON.stringify(record)).not.toMatch(
		/private-work|secret-token|secret token|authorization|body/,
	);
});
