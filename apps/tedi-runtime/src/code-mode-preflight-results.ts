import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { isCodeModeResultHandle } from "@tedix/tedi-codemode-core/bounded-result";

/** MCP transports may wrap or objectify a Code Mode array. Never accept a clipped result. */
export function discoveryRows(value: unknown, depth = 0): unknown[] | null {
	if (Array.isArray(value)) return value;
	if (depth > 3) return null;
	if (typeof value === "string") {
		if (value.length > 300_000) return null;
		try {
			return discoveryRows(JSON.parse(value), depth + 1);
		} catch {
			return null;
		}
	}
	if (!value || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	if (record.__tedix_truncated === true) return null;
	for (const key of ["result", "results", "data"]) {
		if (!Object.hasOwn(record, key)) continue;
		const rows = discoveryRows(record[key], depth + 1);
		if (rows) return rows;
	}
	const keys = Object.keys(record).filter((key) => key !== "length");
	if (!keys.length || keys.some((key) => !/^(0|[1-9]\d*)$/.test(key)))
		return null;
	keys.sort((a, b) => Number(a) - Number(b));
	if (
		keys.some((key, index) => Number(key) !== index) ||
		(record.length !== undefined && record.length !== keys.length)
	)
		return null;
	return keys.map((key) => record[key]);
}

/** Find the record a Code Mode transport wrapped (JSON text or `result`/`data`). */
function codeModeRecord(
	value: unknown,
	match: (record: Record<string, unknown>) => boolean,
	depth = 0,
): Record<string, unknown> | null {
	if (depth > 3) return null;
	if (typeof value === "string") {
		if (value.length > 300_000) return null;
		try {
			return codeModeRecord(JSON.parse(value), match, depth + 1);
		} catch {
			return null;
		}
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (match(record)) return record;
	for (const key of ["result", "data"]) {
		if (!Object.hasOwn(record, key)) continue;
		const found = codeModeRecord(record[key], match, depth + 1);
		if (found) return found;
	}
	return null;
}

/** JSON-escaped page text must stay under the gateway's own result budget. */
const RESULT_PAGE_CHARS = 10_000;
/** 16 callables at the 16k schema cap still fit. */
const MAX_RESULT_PAGES = 32;

/**
 * The gateway keeps an over-budget `code` result behind a
 * `__tedix_result_handle` envelope. Page it back in full through
 * `discover.read_result` with the same credential; the reassembled value is
 * then verified like an inline one. Returns `result` unchanged when it is not
 * a handle, and `null` when a page is unusable, so authority is never read
 * from a preview.
 */
export async function resolveCodeModeResultHandle(
	result: unknown,
	execute: (code: string) => Promise<unknown>,
	pageChars = RESULT_PAGE_CHARS,
): Promise<unknown> {
	const envelope = codeModeRecord(result, isCodeModeResultHandle);
	if (!envelope) return result;
	const handle = envelope.handle;
	if (typeof handle !== "string" || !/^[\w-]{1,128}$/.test(handle)) return null;
	const parts: string[] = [];
	let offset = 0;
	for (let page = 0; page < MAX_RESULT_PAGES; page++) {
		const data = codeModeRecord(
			await execute(
				`async () => await discover.read_result(${codeModeLiteral({ handle, offset, limit: pageChars })})`,
			),
			(record) =>
				record.handle === handle &&
				record.__tedix_result_handle !== true &&
				(record.complete === true || typeof record.text === "string"),
		);
		if (!data) return null;
		if (data.complete === true && "value" in data && !parts.length)
			return data.value;
		if (typeof data.text !== "string") return null;
		parts.push(data.text);
		if (data.nextOffset === undefined) {
			try {
				return JSON.parse(parts.join(""));
			} catch {
				return null;
			}
		}
		if (typeof data.nextOffset !== "number" || data.nextOffset <= offset)
			return null;
		offset = data.nextOffset;
	}
	return null;
}

const CATALOG_NOT_EXPOSED = /is not exposed in the current gateway catalog/i;

function isRetryablePreflightRead(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const message = error.message;
	if (/\b(?:FORBIDDEN|UNAUTHORIZED|BAD_REQUEST|CONFLICT)\b/.test(message))
		return false;
	const status =
		"status" in error
			? error.status
			: Number(/^Stateless MCP \S+ failed \((\d{3})\):/.exec(message)?.[1]);
	if (
		typeof status === "number" &&
		(status === 408 || status === 429 || status >= 500)
	)
		return true;
	return (
		CATALOG_NOT_EXPOSED.test(message) ||
		/\b(?:tedi_validation_unavailable|external_agent_validation_unavailable|human_mcp_grant_unavailable|SERVICE_UNAVAILABLE)\b/.test(
			message,
		) ||
		/tool policy could not be verified; no action was executed|\bfetch failed\b|\btimed out\b|\bconnection (?:closed|reset)\b/i.test(
			message,
		)
	);
}

/** Re-read metadata only. Authorization must come from a complete response. */
export async function retryPreflightRead(
	read: () => Promise<unknown>,
	delaysMs: readonly number[],
): Promise<unknown> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await read();
		} catch (error) {
			const delay = delaysMs[attempt];
			if (delay === undefined || !isRetryablePreflightRead(error)) throw error;
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

/**
 * The Workflow treats this reason as terminal after the read budget is spent.
 */
export function preflightReadError(message: string): Error {
	if (message.startsWith("Delegation preflight failed: "))
		return new Error(message);
	return new Error(
		`Delegation preflight failed: the tedi's tool connection could not be read (${message.slice(0, 200)}); return to Home and retry`,
	);
}
