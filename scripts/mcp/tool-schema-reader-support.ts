import type { Readable } from "node:stream";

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
 * D1 retries after a transient Cloudflare API network failure of the child.
 * Reads and `--apply` writes both retry: each write is a DELETE by id or an
 * UPDATE to fixed schema values, so repeating one that may have landed is safe.
 * Waits of 2-3 s, 5-7.5 s and 10-15 s (base plus up to 50% jitter) outlast a
 * blip of several seconds and, at most 25.5 s, stay well inside the deadline.
 */
export const READER_TRANSIENT_RETRIES = 3;
export const READER_RETRY_BACKOFF_MS = [2_000, 5_000, 10_000] as const;
export const READER_RETRY_JITTER = 0.5;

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
