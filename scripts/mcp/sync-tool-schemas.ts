#!/usr/bin/env bun

import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import {
	accessSync,
	constants,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";

/**
 * Drift gate: D1 `app_tools` schemas vs oRPC contract zod schemas.
 *
 * Source of truth: `packages/api-contract/src/contracts/`.
 * Target: every `app_tools` row on the tedix admin app with `transport='rpc'`.
 *
 * Input schemas are MCP JSON Schema root objects because tool calls pass named
 * argument objects. Output schemas match the shared SDK adapter: object results
 * stay direct; non-object results use its `{ data: value }` envelope.
 *
 * Modes:
 *   --apply            Repair D1 schemas directly through Wrangler D1, deleting
 *                      stale contract-backed RPC rows and updating drifted
 *                      input/output schema columns.
 *   --check            CI gate. Fails on any drift. Existing drift is not
 *                      tolerated; run ToolSchemaSyncWorkflow with
 *                      pruneStale=true for rows whose source contract was
 *                      intentionally removed.
 *   --dry-run          default — print diffs, never fail.
 *   --only=<id>[,...]  restrict to specific tool_ids (debugging).
 *
 * `--check` and `--dry-run` are read-only. Normal operator writes go through the
 * ToolSchemaSyncWorkflow exposed by Tedix admin MCP (`tool.run_tool_schema_sync`).
 * The deploy workflow runs that sync before this check and uses `--apply` as
 * the synchronous CI repair path because Cloudflare Workflow execution is
 * asynchronous.
 */

import {
	listContractEndpoints,
	resolveContractEndpoint,
} from "@tedix/api-contract/utils/contract-routers";
import {
	zodToStructuredOutputJsonSchema,
	zodToToolInputJsonSchema,
} from "@tedix/api-contract/utils/tool-json-schema";
import { auditedRemoteD1ExecuteArgv } from "../lib/remote-d1.ts";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";

const TEDIX_ADMIN_APP_SLUG = "tedix";
const TEDIX_APP_ID_SQL = `(SELECT id FROM apps WHERE slug = '${TEDIX_ADMIN_APP_SLUG}')`;
// The binding name resolves to whichever database apps/api/wrangler.jsonc binds.
const D1_DB = "DB";

const IGNORE_DRIFT: Record<string, string> = {};

export const REQUIRED_PROJECTION_ENDPOINTS = [
	"workflows/listDefinitions",
	"skills/listPromotionCandidates",
	"skills/listWorkflowSchedules",
	"skills/proposeWorkflowImprovement",
	"skills/inspectWorkflowImprovement",
	"skills/activateWorkflowImprovement",
	"flywheelHealth/learningCurves",
	"flywheelHealth/getOrphanRunHealth",
	"memoryGraph/graph/path",
	"memoryGraph/graph/similar",
	"memoryGraph/graph/communities",
	"memoryGraph/graph/influence",
	"memoryGraph/graph/health",
	"memoryGraph/graph/sync",
	"memoryGraph/graph/maintenance",
	"memoryGraph/graph/maintenanceTaskStatus",
	"memoryGraph/graph/maintenanceTaskCancel",
	"memoryEntities/createEntity",
	"memoryEntities/recordMention",
	"memoryEntities/listCandidates",
	"memoryEntities/proposeResolution",
	"memoryEntities/proposeResolutionRollback",
	"memoryEntities/reviewResolution",
	"memoryEntities/getMentionResolution",
	"graphRetrievalBenchmarks/createSuite",
	"graphRetrievalBenchmarks/addCase",
	"graphRetrievalBenchmarks/lockSuite",
	"graphRetrievalBenchmarks/getSuite",
	"graphRetrievalBenchmarks/startPair",
	"graphRetrievalBenchmarks/recordObservation",
	"graphRetrievalBenchmarks/completeRun",
	"graphRetrievalBenchmarks/executePair",
	"graphRetrievalBenchmarks/evaluatePair",
	"graphRetrievalBenchmarks/getRun",
	"graphRetrievalBenchmarks/getGate",
] as const;

/**
 * Raw stdout+stderr bytes one child command may produce. The schema read is
 * paged (see TOOL_SCHEMA_PAGE_BYTES), so this bounds one page, not the total
 * schema size: a page of up to 8 MiB of schema JSON plus one more row, with
 * every character JSON-escaped once more in Wrangler's output, stays under it.
 */
export const READER_RAW_BYTE_LIMIT = 33_554_432;
/** Schema JSON bytes after which a SELECT page stops taking further rows. */
export const TOOL_SCHEMA_PAGE_BYTES = 8_388_608;
/**
 * Whole-run deadline. Paged Wrangler reads plus transient retries can pass 30 s
 * on a loaded deploy runner; the ops deploy step also bounds the process itself.
 */
export const READER_DEADLINE_MS = 120_000;
/** Per-stream tail kept for refusal diagnostics; bounded and redacted before printing. */
export const READER_DIAGNOSTIC_TAIL_CHARS = 2_000;

/**
 * A refusal carries a fixed stage message plus an optional cause (exit status,
 * redacted child output tail) so a failed deploy step says what went wrong.
 * The message stays fixed; only `main` prints the cause, after redaction.
 */
export class ReaderRefusal extends Error {
	constructor(
		stage: string,
		readonly detail?: string,
	) {
		super(`Schema reader refused: ${stage}.`);
		this.name = "ReaderRefusal";
	}
}

/**
 * D1 retries after a transient Cloudflare API network failure of the child.
 * Reads and `--apply` writes both retry: each write is a DELETE by id or an
 * UPDATE to fixed schema values, so repeating one that may have landed is safe.
 * Waits of 2-3 s, 5-7.5 s and 10-15 s (base plus up to 50% jitter) outlast a
 * blip of several seconds and, at most 25.5 s, stay well inside the deadline.
 */
export const READER_TRANSIENT_RETRIES = 3;
export const READER_RETRY_BACKOFF_MS = [2_000, 5_000, 10_000] as const;
const READER_RETRY_JITTER = 0.5;
const TRANSIENT_CHILD_FAILURE =
	/\bfetch failed\b|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|\bsocket hang up\b|\b(?:HTTP|status)(?: code)?[ :]*5\d\d\b|\bInternal Server Error\b|\bBad Gateway\b|\bService Unavailable\b|\bGateway Timeout\b/i;
/** A failed child whose output names a transient network error; not yet terminal. */
class TransientChildFailure extends ReaderRefusal {
	constructor(
		readonly stage: string,
		detail: string,
	) {
		super(stage, detail);
	}
}

const ANSI_ESCAPE = new RegExp(
	`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`,
	"g",
);
const SECRET_ENV_NAME =
	/TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIAL|API_KEY|PRIVATE_KEY|_KEY$/i;
/** Strip control characters, mask secret-named env values and bearer tokens, keep the tail. */
export function redactDiagnostic(
	text: string,
	env: Readonly<Record<string, string | undefined>> = {},
	limit = READER_DIAGNOSTIC_TAIL_CHARS,
): string {
	let out = text;
	const secrets = Object.entries(env)
		.filter(
			(entry): entry is [string, string] =>
				SECRET_ENV_NAME.test(entry[0]) &&
				typeof entry[1] === "string" &&
				entry[1].length >= 8,
		)
		.sort((a, b) => b[1].length - a[1].length);
	for (const [name, value] of secrets)
		out = out.split(value).join(`[redacted ${name}]`);
	out = Array.from(
		out
			.replace(ANSI_ESCAPE, "")
			.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"),
		// Drop control characters (and CR) except newline and tab.
		(char) => {
			const code = char.charCodeAt(0);
			return (code < 32 && code !== 9 && code !== 10) || code === 127
				? ""
				: char;
		},
	)
		.join("")
		.trim();
	return out.length > limit ? `…${out.slice(out.length - limit)}` : out;
}

export interface ReaderChild {
	readonly pid?: number;
	readonly stdout: Readable;
	readonly stderr: Readable;
	on(event: "error", listener: (error: Error) => void): unknown;
	on(
		event: "close",
		listener: (code: number | null, signal: string | null) => void,
	): unknown;
}
export interface ReaderTools {
	readonly node: string;
	readonly wrangler: string;
	readonly config: string;
}
/** Primitive collaborators only; production never selects them from arguments/config. */
export interface ReaderIo {
	readonly platform: string;
	now(): number;
	setTimer(callback: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
	resolveTools(): ReaderTools | Promise<ReaderTools>;
	spawn(argv: readonly string[]): ReaderChild;
	killGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
	log(line: string): void;
	error(line: string): void;
	/** Environment whose secret-named values are masked from printed causes. */
	readonly env?: Readonly<Record<string, string | undefined>>;
}
export interface ReaderScope {
	readonly signal: AbortSignal | undefined;
	/** Raw bytes read across all commands; observed only, never a limit. */
	readonly rawBytes: number;
	check(): void;
	remaining(): number;
	/** A fresh READER_RAW_BYTE_LIMIT budget for one child command. */
	meter(): (bytes: number) => void;
	fail(stage: string, detail?: string): Error;
}

/**
 * One original monotonic deadline for the whole run, private from its callers,
 * and a raw byte budget per command so paged reads never depend on total size.
 */
export function createReaderScope(
	io: ReaderIo,
	signal?: AbortSignal,
): ReaderScope {
	const now = io.now.bind(io);
	const start = now();
	const deadline = start + READER_DEADLINE_MS;
	let last = start;
	let bytes = 0;
	let terminal: Error | undefined;
	const fail = (stage: string, detail?: string) => {
		terminal ??= new ReaderRefusal(stage, detail);
		return terminal;
	};
	const check = () => {
		if (terminal) throw terminal;
		const current = now();
		if (
			!Number.isFinite(start) ||
			!Number.isFinite(current) ||
			current < last ||
			current >= deadline
		)
			throw fail(
				"deadline",
				`${READER_DEADLINE_MS} ms reader deadline reached after ${Math.round(current - start)} ms`,
			);
		last = current;
		if (signal?.aborted) throw fail("aborted");
	};
	return Object.freeze({
		signal,
		get rawBytes() {
			return bytes;
		},
		check,
		remaining() {
			check();
			return deadline - now();
		},
		meter() {
			let used = 0;
			return (size: number) => {
				check();
				if (
					!Number.isSafeInteger(size) ||
					size < 0 ||
					used + size > READER_RAW_BYTE_LIMIT
				)
					throw fail("raw byte budget");
				used += size;
				bytes += size;
			};
		},
		fail,
	});
}

interface ToolFiles {
	realpath(path: string): string;
	isFile(path: string): boolean;
	read(path: string): string;
	findNode(): string | null;
}
/** Check only the installed owning package; no package runner/download fallback. */
export function resolveInstalledReaderTools(
	root: string,
	files: ToolFiles,
): ReaderTools {
	let step = "realpath node_modules/wrangler";
	try {
		const packageRoot = files.realpath(join(root, "node_modules/wrangler"));
		step = "wrangler package.json name/bin";
		const pkg = JSON.parse(files.read(join(packageRoot, "package.json"))) as {
			name?: string;
			bin?: { wrangler?: string };
		};
		if (pkg.name !== "wrangler" || pkg.bin?.wrangler !== "./bin/wrangler.js")
			throw new Error();
		const expected = join(packageRoot, "bin/wrangler.js");
		step = "node_modules/.bin/wrangler resolves to the package entry";
		const wrangler = files.realpath(join(root, "node_modules/.bin/wrangler"));
		if (wrangler !== expected || !files.isFile(wrangler)) throw new Error();
		step = "executable node on PATH";
		const candidate = files.findNode();
		if (!candidate) throw new Error();
		const node = files.realpath(candidate);
		if (!files.isFile(node)) throw new Error();
		return Object.freeze({
			node,
			wrangler,
			config: join(root, "apps/api/wrangler.jsonc"),
		});
	} catch (failure) {
		const code = (failure as NodeJS.ErrnoException)?.code;
		throw new ReaderRefusal(
			"installed tools",
			`failed check: ${step}${typeof code === "string" ? ` (${code})` : ""}`,
		);
	}
}

function productionIo(): ReaderIo {
	return {
		platform: process.platform,
		now: () => performance.now(),
		setTimer: (callback, ms) => setTimeout(callback, ms),
		clearTimer: (handle) =>
			clearTimeout(handle as ReturnType<typeof setTimeout>),
		resolveTools: () =>
			resolveInstalledReaderTools(
				fileURLToPath(new URL("../../", import.meta.url)),
				{
					realpath: realpathSync,
					isFile: (path) => statSync(path).isFile(),
					read: (path) => readFileSync(path, "utf8"),
					findNode: () => {
						for (const directory of (process.env.PATH ?? "").split(":")) {
							if (!directory) continue;
							const candidate = resolve(directory, "node");
							try {
								accessSync(candidate, constants.X_OK);
								if (statSync(candidate).isFile()) return candidate;
							} catch {
								/* Try the next existing executable only. */
							}
						}
						return null;
					},
				},
			),
		spawn: ([node, ...args]) => {
			// Wrangler's launcher forwards Node flags to its CLI subprocess.
			const d1 = args[1] === "d1" && args[2] === "execute";
			const preload = fileURLToPath(
				new URL("./d1-transport-diagnostic.cjs", import.meta.url),
			);
			return spawn(node!, d1 ? ["--require", preload, ...args] : args, {
				detached: true,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
		},
		killGroup: (pid, signal) => {
			process.kill(-pid, signal);
		},
		log: (line) => console.log(line),
		error: (line) => console.error(line),
		env: process.env,
	};
}

/** Executable basename plus subcommand words; never SQL or other argument values. */
function commandLabel(argv: readonly string[]): string {
	const executable = (path: string) => path.split("/").pop() ?? path;
	return [
		...argv.slice(0, 2).map(executable),
		...argv.slice(2, 4).filter((arg) => /^[a-z][a-z0-9-]*$/i.test(arg)),
	].join(" ");
}

/** A failure's errno code or name/message only, for a later redacted cause line. */
function errorCause(failure: unknown): string {
	if (!(failure instanceof Error)) return "non-Error failure";
	const code = (failure as NodeJS.ErrnoException).code;
	return `${typeof code === "string" ? `${code}: ` : ""}${failure.name}: ${failure.message}`;
}

/** Streams drain concurrently; success needs both EOFs and the owned close status. */
function collectCommand(
	argv: readonly string[],
	scope: ReaderScope,
	io: ReaderIo,
	{ retryTransient = false }: { retryTransient?: boolean } = {},
): Promise<string> {
	scope.check();
	if (io.platform === "win32") throw scope.fail("unsupported process groups");
	const command = Object.freeze([...argv]);
	const spawnChild = io.spawn.bind(io);
	const killGroup = io.killGroup.bind(io);
	const setTimer = io.setTimer.bind(io);
	const clearTimer = io.clearTimer.bind(io);
	return new Promise((resolveResult, reject) => {
		let child: ReaderChild;
		try {
			child = spawnChild(command);
		} catch (failure) {
			reject(scope.fail("spawn", errorCause(failure)));
			return;
		}
		const pid = child.pid;
		let terminal = false;
		let timer: unknown;
		let stdoutEnd = false;
		let stderrEnd = false;
		const chunks: string[] = [];
		const charge = scope.meter();
		// Bounded rolling tail of stderr, only ever printed (redacted) on refusal.
		let stderrTail = "";
		const keepTail = (text: string) => {
			stderrTail = (stderrTail + text).slice(-READER_DIAGNOSTIC_TAIL_CHARS);
		};
		const exitDetail = (code: number | null, signal: string | null) => {
			const stdoutTail = chunks.join("").slice(-READER_DIAGNOSTIC_TAIL_CHARS);
			return [
				`\`${commandLabel(command)}\` exited with code ${code ?? "none"}, signal ${signal ?? "none"}` +
					(stdoutEnd && stderrEnd
						? ""
						: `; streams ended: stdout=${stdoutEnd} stderr=${stderrEnd}`),
				stderrTail.trim() ? `stderr tail:\n${stderrTail}` : "stderr: (empty)",
				stdoutTail.trim() ? `stdout tail:\n${stdoutTail}` : "stdout: (empty)",
			].join("\n");
		};
		const outDecoder = new TextDecoder("utf-8", { fatal: true });
		const errDecoder = new TextDecoder("utf-8", { fatal: true });
		const cleanup = () => {
			clearTimer(timer);
			scope.signal?.removeEventListener("abort", onAbort);
		};
		const refuse = (stage: string, detail?: string, transient = false) => {
			if (terminal) return;
			terminal = true;
			let error = transient
				? new TransientChildFailure(stage, detail ?? "")
				: scope.fail(stage, detail);
			cleanup();
			chunks.length = 0;
			child.stdout.destroy();
			child.stderr.destroy();
			if (Number.isSafeInteger(pid) && pid! > 0 && pid !== process.pid) {
				let confirmed = true;
				for (const signal of ["SIGTERM", "SIGKILL"] as const) {
					try {
						killGroup(pid!, signal);
					} catch (failure) {
						// ESRCH means the owned group is already absent.
						if ((failure as NodeJS.ErrnoException)?.code !== "ESRCH")
							confirmed = false;
					}
				}
				if (!confirmed) {
					const cause = (error as ReaderRefusal).detail;
					// A transient failure was never recorded, so this one is terminal.
					error = transient
						? scope.fail("cancellation unconfirmed", cause)
						: new ReaderRefusal("cancellation unconfirmed", cause);
				}
			}
			reject(error);
		};
		const onAbort = () => refuse("aborted");
		const read = (chunk: unknown, decoder: TextDecoder, keep: boolean) => {
			if (terminal) return;
			try {
				if (!(chunk instanceof Uint8Array)) throw scope.fail("stream chunk");
				charge(chunk.byteLength);
				const decoded = decoder.decode(chunk, { stream: true });
				if (keep) chunks.push(decoded);
				else keepTail(decoded);
			} catch {
				refuse("stream or byte budget");
			}
		};
		child.stdout.on("data", (chunk: unknown) => read(chunk, outDecoder, true));
		child.stderr.on("data", (chunk: unknown) => read(chunk, errDecoder, false));
		child.stdout.on("error", (failure) =>
			refuse("stdout", errorCause(failure)),
		);
		child.stderr.on("error", (failure) =>
			refuse("stderr", errorCause(failure)),
		);
		child.on("error", (failure) =>
			refuse("spawn", `\`${commandLabel(command)}\`: ${errorCause(failure)}`),
		);
		child.stdout.on("end", () => {
			if (terminal) return;
			try {
				scope.check();
				chunks.push(outDecoder.decode());
				stdoutEnd = true;
			} catch {
				refuse("stdout UTF8 or deadline");
			}
		});
		child.stderr.on("end", () => {
			if (terminal) return;
			try {
				scope.check();
				keepTail(errDecoder.decode());
				stderrEnd = true;
			} catch {
				refuse("stderr UTF8 or deadline");
			}
		});
		child.on("close", (code, signal) => {
			if (terminal) return;
			try {
				scope.check();
				if (code !== 0 || signal !== null || !stdoutEnd || !stderrEnd) {
					const detail = exitDetail(code, signal);
					refuse(
						"child status or incomplete streams",
						detail,
						retryTransient &&
							code !== 0 &&
							code !== null &&
							stdoutEnd &&
							stderrEnd &&
							TRANSIENT_CHILD_FAILURE.test(
								`${stderrTail.replace(/^D1 transport error: [A-Z0-9_]+$/gm, "")}\n${chunks.join("")}`,
							),
					);
					return;
				}
				const output = chunks.join("");
				chunks.length = 0;
				scope.check();
				terminal = true;
				cleanup();
				resolveResult(output);
			} catch {
				refuse("deadline");
			}
		});
		if (!Number.isSafeInteger(pid) || pid! <= 0 || pid === process.pid) {
			refuse("missing owned PID");
			return;
		}
		try {
			scope.check();
			scope.signal?.addEventListener("abort", onAbort, { once: true });
			timer = setTimer(() => refuse("deadline"), scope.remaining());
		} catch {
			refuse("deadline or aborted");
		}
	});
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
interface D1Report {
	results: unknown[];
}
export async function executeD1(
	sql: string,
	scope: ReaderScope,
	io: ReaderIo,
	tools: ReaderTools,
): Promise<D1Report> {
	scope.check();
	const argv = [
		tools.node,
		tools.wrangler,
		...auditedRemoteD1ExecuteArgv({
			database: D1_DB,
			config: tools.config,
			sql,
			caller: "scripts/mcp/sync-tool-schemas.ts",
			env: { ...process.env, ...io.env },
		}),
	];
	let output: string;
	for (let retry = 0; ; retry++) {
		try {
			output = await collectCommand(argv, scope, io, { retryTransient: true });
			break;
		} catch (failure) {
			if (!(failure instanceof TransientChildFailure)) throw failure;
			if (retry >= READER_TRANSIENT_RETRIES)
				throw scope.fail(
					failure.stage,
					`${failure.detail}\n(after ${READER_TRANSIENT_RETRIES} retries)`,
				);
			const base = READER_RETRY_BACKOFF_MS[retry]!;
			const delay = Math.min(
				Math.round(base * (1 + Math.random() * READER_RETRY_JITTER)),
				scope.remaining(),
			);
			await new Promise<void>((resolveDelay) => {
				io.setTimer(resolveDelay, delay);
			});
			scope.check();
		}
	}
	scope.check();
	try {
		const parsed: unknown = JSON.parse(output);
		scope.check();
		if (
			!Array.isArray(parsed) ||
			parsed.length !== 1 ||
			!record(parsed[0]) ||
			parsed[0].success !== true ||
			!Array.isArray(parsed[0].results) ||
			(Object.hasOwn(parsed[0], "error") && parsed[0].error !== null) ||
			(Object.hasOwn(parsed[0], "errors") &&
				(!Array.isArray(parsed[0].errors) || parsed[0].errors.length !== 0))
		)
			throw scope.fail("D1 result envelope");
		return { results: parsed[0].results };
	} catch {
		throw scope.fail("D1 JSON or envelope");
	}
}

interface D1ToolState {
	id: string;
	toolId: string;
	toolTypeId: string | null;
	schemaDialect: string | null;
	inputSchema: unknown;
	outputSchema: unknown;
	endpoint: string | null;
}
const SCHEMA_JSON_BYTES = `COALESCE(length(CAST(json(input_schema) AS BLOB)), 0) + COALESCE(length(CAST(json(output_schema) AS BLOB)), 0)`;
/**
 * One keyset page of contract-backed RPC rows, ordered by id after `after`.
 * Rows are taken until TOOL_SCHEMA_PAGE_BYTES of schema JSON precede the next
 * one (the first row always fits), so each Wrangler result stays bounded
 * however many tools exist. `has_more` says whether rows remain after the page.
 */
export function toolSchemaPageSelect(after: string | null): string {
	const cursor = after === null ? "" : ` AND id > ${sqlString(after)}`;
	return `WITH remaining AS (SELECT id, SUM(${SCHEMA_JSON_BYTES}) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) - (${SCHEMA_JSON_BYTES}) AS bytes_before FROM app_tools WHERE app_id = ${TEDIX_APP_ID_SQL} AND json_extract(config, '$.transport') = 'rpc'${cursor}) SELECT t.id AS id, t.tool_id AS tool_id, t.tool_type_id AS tool_type_id, t.schema_dialect AS schema_dialect, json(t.input_schema) AS input_schema, json(t.output_schema) AS output_schema, json_extract(t.config, '$.endpoint') AS endpoint, EXISTS (SELECT 1 FROM remaining WHERE bytes_before >= ${TOOL_SCHEMA_PAGE_BYTES}) AS has_more FROM app_tools t JOIN remaining r ON r.id = t.id WHERE r.bytes_before < ${TOOL_SCHEMA_PAGE_BYTES} ORDER BY t.id`;
}
async function fetchD1Rows(
	scope: ReaderScope,
	io: ReaderIo,
	tools: ReaderTools,
): Promise<D1ToolState[]> {
	const rows: D1ToolState[] = [];
	let after: string | null = null;
	for (;;) {
		const page = await fetchD1Page(after, scope, io, tools);
		rows.push(...page.rows);
		const last = page.rows.at(-1);
		if (!page.hasMore || !last) return rows;
		after = last.id;
	}
}
async function fetchD1Page(
	after: string | null,
	scope: ReaderScope,
	io: ReaderIo,
	tools: ReaderTools,
): Promise<{ rows: D1ToolState[]; hasMore: boolean }> {
	const parsed = await executeD1(toolSchemaPageSelect(after), scope, io, tools);
	scope.check();
	let hasMore = false;
	let previous = after;
	const rows = parsed.results.map((row) => {
		scope.check();
		if (
			!record(row) ||
			typeof row.id !== "string" ||
			// Strictly increasing ids keep paging finite and free of repeats.
			(previous !== null && row.id <= previous) ||
			(row.has_more !== 0 && row.has_more !== 1) ||
			typeof row.tool_id !== "string" ||
			![
				"tool_type_id",
				"schema_dialect",
				"input_schema",
				"output_schema",
				"endpoint",
			].every(
				(key) =>
					Object.hasOwn(row, key) &&
					(row[key] === null || typeof row[key] === "string"),
			)
		)
			throw scope.fail("SELECT row aliases");
		previous = row.id;
		hasMore ||= row.has_more === 1;
		try {
			const value = {
				id: row.id,
				toolId: row.tool_id,
				toolTypeId: row.tool_type_id as string | null,
				schemaDialect: row.schema_dialect as string | null,
				inputSchema:
					row.input_schema === null
						? null
						: JSON.parse(row.input_schema as string),
				outputSchema:
					row.output_schema === null
						? null
						: JSON.parse(row.output_schema as string),
				endpoint: row.endpoint as string | null,
			};
			scope.check();
			return value;
		} catch {
			throw scope.fail("nested schema JSON");
		}
	});
	return { rows, hasMore };
}

function diff(
	toolId: string,
	column: "inputSchema" | "outputSchema",
	expected: unknown,
	actual: unknown,
): string {
	return [
		`--- D1 ${column} (${toolId}) ----------------------------------------`,
		JSON.stringify(actual, null, 2),
		`+++ contract ${column} (${toolId}) ----------------------------------`,
		JSON.stringify(expected, null, 2),
	].join("\n");
}

function sqlString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function sqlJson(value: unknown): string {
	if (value === null || value === undefined) return "NULL";
	return sqlString(JSON.stringify(value));
}

async function deleteStaleRow(
	row: D1ToolState,
	execute: (sql: string) => Promise<D1Report>,
): Promise<void> {
	await execute(
		`DELETE FROM app_tools WHERE id = ${sqlString(row.id)} AND app_id = ${TEDIX_APP_ID_SQL}`,
	);
}

async function updateSchemaRow(
	row: D1ToolState,
	patch: {
		inputSchema?: unknown;
		outputSchema?: unknown;
		toolTypeId?: "rpc";
		schemaDialect?: "json-schema-2020-12";
	},
	execute: (sql: string) => Promise<D1Report>,
): Promise<void> {
	const schemas: string[] = [];
	if (patch.inputSchema !== undefined) {
		schemas.push(`input_schema = ${sqlJson(patch.inputSchema)}`);
	}
	if (patch.outputSchema !== undefined) {
		schemas.push(`output_schema = ${sqlJson(patch.outputSchema)}`);
	}
	const assignments: string[] = [];
	if (patch.toolTypeId) {
		assignments.push(`tool_type_id = ${sqlString(patch.toolTypeId)}`);
	}
	if (patch.schemaDialect) {
		assignments.push(`schema_dialect = ${sqlString(patch.schemaDialect)}`);
	}
	assignments.push(`schema_source = 'orpc'`);
	if (row.endpoint) {
		assignments.push(`schema_source_ref = ${sqlString(row.endpoint)}`);
	}
	const now = new Date().toISOString();
	assignments.push(`schema_synced_at = ${sqlString(now)}`);
	assignments.push(`updated_at = ${sqlString(now)}`);

	// D1 rejects statements over 100 KB (SQLITE_TOOBIG). Large tools such as
	// create_organizations exceed that with both schemas together, so each
	// schema gets its own UPDATE and the last one also records the sync.
	const statements = schemas.length
		? schemas.map((schema, i) =>
				i === schemas.length - 1 ? [schema, ...assignments] : [schema],
			)
		: [assignments];
	for (const set of statements) {
		await execute(
			`UPDATE app_tools SET ${set.join(", ")} WHERE id = ${sqlString(row.id)} AND app_id = ${TEDIX_APP_ID_SQL}`,
		);
	}
}

export async function main(
	args: readonly string[] = process.argv.slice(2),
	primitiveIo: ReaderIo = productionIo(),
	signal?: AbortSignal,
): Promise<number> {
	// Capture collaborators/arguments before any await; neither is a mutable grant.
	const io: ReaderIo = Object.freeze(
		Object.fromEntries(
			Object.entries(primitiveIo).map(([key, value]) => [
				key,
				typeof value === "function" ? value.bind(primitiveIo) : value,
			]),
		) as unknown as ReaderIo,
	);
	const scope = createReaderScope(io, signal);
	const argv = [...args];
	const log = (line: string) => {
		scope.check();
		io.log(line);
	};
	const mode: "apply" | "check" | "dry-run" = argv.includes("--apply")
		? "apply"
		: argv.includes("--check")
			? "check"
			: "dry-run";
	const onlyArg = argv.find((arg) => arg.startsWith("--only="));
	const onlyFilter = onlyArg
		? new Set(onlyArg.slice("--only=".length).split(",").filter(Boolean))
		: null;
	try {
		scope.check();
		if (io.platform === "win32") throw scope.fail("unsupported process groups");
		const tools = Object.freeze({ ...(await io.resolveTools()) });
		scope.check();
		const version = await collectCommand([tools.node, "--version"], scope, io);
		scope.check();
		if (
			!/^v\d+\.\d+\.\d+\s*$/.test(version) ||
			Number(version.slice(1).split(".")[0]) < 22
		)
			throw scope.fail(
				"Node minimum 22",
				`${tools.node} reported ${JSON.stringify(version.trim().slice(0, 40))}`,
			);
		const execute = (sql: string) => executeD1(sql, scope, io, tools);
		scope.check();
		log(
			`# Sync tool schemas — mode: ${mode}${onlyFilter ? ` (filter: ${[...onlyFilter].join(",")})` : ""}\n`,
		);
		const rows = await fetchD1Rows(scope, io, tools);
		scope.check();
		const filtered = onlyFilter
			? rows.filter((row) => onlyFilter.has(row.toolId))
			: rows;

		const buckets = {
			inSync: [] as string[],
			missingSchema: [] as string[],
			realMismatch: [] as string[],
			converterUnsupported: [] as string[],
			noContract: [] as string[],
			missingProjection: [] as string[],
			typeDrift: [] as string[],
			ignored: [] as string[],
			applied: [] as string[],
		};

		if (!onlyFilter) {
			const rowEndpoints = new Set(
				rows
					.map((row) => row.endpoint)
					.filter((endpoint): endpoint is string => !!endpoint),
			);
			const contractEndpoints = new Set(
				listContractEndpoints({ includeInternal: true }).map(
					(endpoint) => `${endpoint.router}/${endpoint.procPath}`,
				),
			);
			for (const endpoint of REQUIRED_PROJECTION_ENDPOINTS) {
				scope.check();
				if (!contractEndpoints.has(endpoint)) {
					buckets.noContract.push(
						`required projection endpoint "${endpoint}" is not in the contract router`,
					);
				} else if (!rowEndpoints.has(endpoint)) {
					buckets.missingProjection.push(
						`required projection endpoint "${endpoint}" has no tedix admin app_tools row`,
					);
				}
			}
		}

		filtered.sort((a, b) => a.toolId.localeCompare(b.toolId));

		for (const row of filtered) {
			scope.check();
			if (!row.endpoint) {
				buckets.noContract.push(`${row.toolId}: config.endpoint is missing`);
				if (mode === "apply") {
					await deleteStaleRow(row, execute);
					scope.check();
					buckets.applied.push(
						`${row.toolId}: deleted missing-endpoint rpc row`,
					);
				}
				continue;
			}
			const lookup = resolveContractEndpoint(row.endpoint);
			if (!lookup) {
				buckets.noContract.push(
					`${row.toolId}: no contract proc at "${row.endpoint}"`,
				);
				if (mode === "apply") {
					await deleteStaleRow(row, execute);
					scope.check();
					buckets.applied.push(`${row.toolId}: deleted stale rpc row`);
				}
				continue;
			}
			const patch: Parameters<typeof updateSchemaRow>[1] = {};
			if (row.toolTypeId !== "rpc") {
				buckets.typeDrift.push(
					`${row.toolId}: tool_type_id=${row.toolTypeId ?? "NULL"} (expected rpc)`,
				);
				patch.toolTypeId = "rpc";
			}
			if (row.schemaDialect !== "json-schema-2020-12") {
				buckets.typeDrift.push(
					`${row.toolId}: schema_dialect=${row.schemaDialect ?? "NULL"} (expected json-schema-2020-12)`,
				);
				patch.schemaDialect = "json-schema-2020-12";
			}
			if (IGNORE_DRIFT[row.toolId]) {
				buckets.ignored.push(
					`${row.toolId}: ignored — ${IGNORE_DRIFT[row.toolId]}`,
				);
				continue;
			}

			let expectedInput: unknown;
			let expectedOutput: unknown;
			try {
				expectedInput = zodToToolInputJsonSchema(lookup.inputSchema);
				expectedOutput = zodToStructuredOutputJsonSchema(lookup.outputSchema);
			} catch {
				buckets.converterUnsupported.push(
					`${row.toolId}: schema conversion unsupported at "${row.endpoint}"`,
				);
				continue;
			}

			let toolInSync = true;
			if (row.inputSchema === null) {
				buckets.missingSchema.push(`${row.toolId}: inputSchema`);
				patch.inputSchema = expectedInput;
				toolInSync = false;
			} else if (
				stableStringify(expectedInput) !== stableStringify(row.inputSchema)
			) {
				log(diff(row.toolId, "inputSchema", expectedInput, row.inputSchema));
				log("");
				buckets.realMismatch.push(`${row.toolId}: inputSchema`);
				patch.inputSchema = expectedInput;
				toolInSync = false;
			}

			if (expectedOutput !== null) {
				if (row.outputSchema === null) {
					buckets.missingSchema.push(`${row.toolId}: outputSchema`);
					patch.outputSchema = expectedOutput;
					toolInSync = false;
				} else if (
					stableStringify(expectedOutput) !== stableStringify(row.outputSchema)
				) {
					log(
						diff(row.toolId, "outputSchema", expectedOutput, row.outputSchema),
					);
					log("");
					buckets.realMismatch.push(`${row.toolId}: outputSchema`);
					patch.outputSchema = expectedOutput;
					toolInSync = false;
				}
			}

			if (mode === "apply" && Object.keys(patch).length > 0) {
				await updateSchemaRow(row, patch, execute);
				scope.check();
				buckets.applied.push(
					`${row.toolId}: updated ${Object.keys(patch).join(", ")}`,
				);
			}

			if (toolInSync) buckets.inSync.push(row.toolId);
		}

		scope.check();
		const printBucket = (label: string, items: string[]) => {
			if (!items.length) return;
			log(`\n# ${label} (${items.length})`);
			for (const item of items) {
				scope.check();
				log(`  ${item}`);
			}
		};

		printBucket("missingSchema", buckets.missingSchema);
		printBucket("realMismatch", buckets.realMismatch);
		printBucket("converterUnsupported", buckets.converterUnsupported);
		printBucket("noContract", buckets.noContract);
		printBucket("missingProjection", buckets.missingProjection);
		printBucket("typeDrift", buckets.typeDrift);
		printBucket("ignored", buckets.ignored);
		printBucket("applied", buckets.applied);

		log(
			`\nSummary: ${buckets.inSync.length} in sync | ${buckets.missingSchema.length} missingSchema | ${buckets.realMismatch.length} realMismatch | ${buckets.converterUnsupported.length} converterUnsupported | ${buckets.noContract.length} noContract | ${buckets.missingProjection.length} missingProjection | ${buckets.typeDrift.length} typeDrift | ${buckets.ignored.length} ignored — over ${filtered.length} rpc-transport tools on tedix admin app`,
		);

		if (mode === "apply") {
			const unrepairable =
				buckets.converterUnsupported.length + buckets.missingProjection.length;
			if (unrepairable > 0) {
				io.error(
					`\nApply finished with ${unrepairable} unrepairable schema issue(s).`,
				);
				return 1;
			}
			log("\nApply complete. Rerun --check to verify D1 state.");
			scope.check();
			return 0;
		}

		if (mode !== "check") {
			scope.check();
			return 0;
		}

		const failing =
			buckets.missingSchema.length +
			buckets.realMismatch.length +
			buckets.converterUnsupported.length +
			buckets.noContract.length +
			buckets.missingProjection.length +
			buckets.typeDrift.length;
		if (failing > 0) {
			io.error(
				`\nDrift detected. Fix through the ToolSchemaSyncWorkflow exposed by Tedix admin MCP (tool.run_tool_schema_sync). For intentionally removed oRPC endpoints, run schema sync with pruneStale=true.`,
			);
			return 1;
		}

		scope.check();
		log("\nCheck passed: no tool schema drift.");

		scope.check();
		return 0;
	} catch (error) {
		// The first line is always a fixed stage; unexpected errors map to "execution".
		const fixed =
			error instanceof Error &&
			/^Schema reader refused: [A-Za-z0-9 -]+\.$/.test(error.message);
		io.error(fixed ? error.message : "Schema reader refused: execution.");
		// The cause (exit status, child output tail, unexpected error) is printed
		// redacted and bounded so a failed deploy step is diagnosable.
		const detail =
			error instanceof ReaderRefusal ? error.detail : errorCause(error);
		// Each child stream tail is already bounded; this caps the whole cause.
		if (detail)
			io.error(
				`Cause: ${redactDiagnostic(detail, io.env, 3 * READER_DIAGNOSTIC_TAIL_CHARS + 1_000)}`,
			);
		return 1;
	}
}

if (import.meta.main) process.exitCode = await main();
