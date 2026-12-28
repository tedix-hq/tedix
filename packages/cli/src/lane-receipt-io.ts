import { AppendWorkAttemptStepsResultSchema } from "@tedix/api-contract/schemas/work-attempt-steps";
import { MAX_LANE_FINAL_MESSAGE } from "@tedix/api-contract/schemas/work-agent-sessions";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { WorkAttemptOutcomeSchema } from "@tedix/api-contract/schemas/work-attempts";
import { NativeProviderActivitySchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { boundLaneResultMessage } from "./lane-result-parse";
import { LaneResultSchema } from "./lane-result-schema";
import { tediLaneTurnReceiptSchema } from "./lane-receipt-schema";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import {
	isReceiptFile,
	readChangedReceipts,
	receiptStamp,
} from "./receipt-index";
import { receiptArchive } from "./lane-receipt-archive";
import { UUID_RE } from "./work-identity";
import { lastLaneOutputTurn } from "./lane-output";

interface InvalidLaneReceipt {
	file: string;
	workItemIds: string[];
	reason: string;
}

export function readReceipt(path: string): Receipt {
	return parseReceipt(readFileSync(path, "utf8"));
}

/**
 * Drops the text a finished run no longer needs: nothing reads its brief back
 * (Tedix receives it blank), yet it was over half of what a runner kept in
 * memory for every run it had ever settled.
 */
export function trimSettledReceipt(row: Record<string, unknown>) {
	if (row.phase !== "settled" || !isRecord(row.telemetry)) return;
	row.telemetry.brief = "";
	row.telemetry.corrections = [];
}

function parseReceipt(text: string): Receipt {
	const row = JSON.parse(text);
	if (isRecord(row)) {
		trimSettledReceipt(row);
		// Older runners held an unproven landing even after settlement failed.
		if (
			row.held &&
			typeof row.note === "string" &&
			/^Admission held: Attempt \S+ already recorded a (failed|rejected) result for Work revision \d+\./.test(
				row.note,
			)
		) {
			delete row.held;
			delete row.note;
		}
		// Old client budgets must not prevent the server from evaluating admission.
		if (
			(row.identicalFailures !== undefined ||
				(typeof row.note === "string" &&
					row.note.startsWith("Automatic execution held"))) &&
			row.held &&
			!(
				typeof row.note === "string" &&
				/^(Stopped by |Admission held:)/.test(row.note)
			)
		)
			row.held = false;
		if (
			row.retryAt !== undefined &&
			row.recheckAt === undefined &&
			(row.phase === "settling" ||
				row.admissionState === "unknown" ||
				(isRecord(row.laneResult) && row.laneResult.outcome === "deferred"))
		)
			row.recheckAt = row.retryAt;
		for (const key of [
			"retries",
			"retryAt",
			"retryDeadlineAt",
			"admissionFailure",
			"admissionFailureSignature",
			"runFailureSignature",
			"runFailureCounted",
			"runRetryAt",
			"identicalFailures",
			"retryable",
			"failureCommented",
		])
			delete row[key];
	}
	return row as Receipt;
}

type LaneReceiptCache = Map<string, { stamp: string; row: Receipt }>;

const NAMED_RECEIPT = /^([0-9a-f-]{36})-(\d+)\.json$/;

/** Nothing for a JSON file that is not a receipt; throws when one is invalid. */
function checkedReceipt(file: string, row: unknown): Receipt | undefined {
	const named = NAMED_RECEIPT.exec(file);
	if (
		isRecord(row) &&
		!named &&
		row.itemId === undefined &&
		![
			"phase",
			"pid",
			"session",
			"executorKey",
			"attemptId",
			"processIdentity",
			"repo",
			"admissionState",
			"outcome",
		].some((key) => key in row)
	)
		return;
	if (
		!isRecord(row) ||
		typeof row.itemId !== "string" ||
		!UUID_RE.test(row.itemId) ||
		!Number.isSafeInteger(row.version) ||
		Number(row.version) < 1 ||
		(named && (named[1] !== row.itemId || Number(named[2]) !== row.version)) ||
		typeof row.phase !== "string" ||
		![
			"preparing",
			"deferred",
			"admitted",
			"running",
			"settling",
			"settled",
			"failed",
		].includes(row.phase) ||
		(row.tediTurn !== undefined &&
			!tediLaneTurnReceiptSchema.safeParse(row.tediTurn).success) ||
		(row.pid !== undefined &&
			(!Number.isSafeInteger(row.pid) || Number(row.pid) <= 0)) ||
		(row.nativeResumeCount !== undefined &&
			(!Number.isSafeInteger(row.nativeResumeCount) ||
				Number(row.nativeResumeCount) < 0)) ||
		(row.sessionRecovery !== undefined &&
			row.sessionRecovery !== "pending" &&
			row.sessionRecovery !== "attempted") ||
		(row.leaseRejected !== undefined &&
			typeof row.leaseRejected !== "boolean") ||
		(row.transportInterrupted !== undefined &&
			typeof row.transportInterrupted !== "boolean") ||
		[
			"session",
			"executorKey",
			"attemptId",
			"retainedAttemptId",
			"processIdentity",
			"repo",
		].some(
			(key) =>
				row[key] !== undefined && (typeof row[key] !== "string" || !row[key]),
		) ||
		(row.admissionState !== undefined &&
			(typeof row.admissionState !== "string" ||
				!["not_sent", "unknown", "rejected", "admitted"].includes(
					row.admissionState,
				))) ||
		(row.outcome !== undefined &&
			!WorkAttemptOutcomeSchema.safeParse(row.outcome).success) ||
		(row.approvalWait !== undefined &&
			!AppendWorkAttemptStepsResultSchema.shape.approvalWait.safeParse(
				row.approvalWait,
			).success) ||
		(row.laneResult !== undefined &&
			(!LaneResultSchema.safeParse(row.laneResult).success ||
				!isRecord(row.laneResult) ||
				row.laneResult.workItemId !== row.itemId ||
				row.laneResult.workVersion !== row.version)) ||
		(row.waitResponseId !== undefined &&
			(typeof row.waitResponseId !== "string" ||
				!UUID_RE.test(row.waitResponseId))) ||
		(row.nativeActivity !== undefined &&
			!NativeProviderActivitySchema.safeParse(row.nativeActivity).success) ||
		(row.providerRecovery !== undefined &&
			(!isRecord(row.providerRecovery) ||
				row.providerRecovery.reason !== "provider_stall" ||
				row.providerRecovery.safeToRetry !== true ||
				typeof row.providerRecovery.observedAt !== "string" ||
				!Number.isFinite(Date.parse(row.providerRecovery.observedAt))))
	)
		throw new Error("Invalid receipt ownership fields");
	return row as unknown as Receipt;
}

/**
 * Fills `cache` without holding the event loop, so the first
 * `readLaneReceipts` of a runner only checks which files changed.
 */
export async function warmLaneReceipts(
	directory: string,
	cache: LaneReceiptCache,
) {
	await readChangedReceipts(
		directory,
		(file) => cache.get(file)?.stamp,
		(file, { stamp }, text) => {
			try {
				const row = checkedReceipt(file, parseReceipt(text));
				if (row) cache.set(file, { stamp, row });
			} catch {
				// readLaneReceipts reports the invalid file.
			}
		},
	);
}

export function readLaneReceipts(
	directory: string,
	cache: LaneReceiptCache = new Map(),
	/** Read only the receipts of this Work Item. */
	itemId?: string,
) {
	const receipts: Receipt[] = [];
	const invalid: InvalidLaneReceipt[] = [];
	const files = readdirSync(directory);
	const folder =
		itemId && UUID_RE.test(itemId)
			? receiptArchive(directory, itemId)
			: undefined;
	const activeCount = files.length;
	if (folder && existsSync(folder)) {
		const active = new Set(files);
		for (const name of readdirSync(folder))
			if (!active.has(name)) files.push(name);
	}
	for (const [index, file] of files.entries()) {
		if (!isReceiptFile(file)) continue;
		const named = NAMED_RECEIPT.exec(file);
		if (itemId && named?.[1] !== itemId) continue;
		let receiptItemId: unknown;
		try {
			const path = join(
				index >= activeCount && folder ? folder : directory,
				file,
			);
			const stamp = receiptStamp(statSync(path));
			const cached = cache.get(file);
			if (cached?.stamp === stamp) {
				receipts.push(cached.row);
				continue;
			}
			const row: unknown = readReceipt(path);
			receiptItemId = isRecord(row) ? row.itemId : undefined;
			const receipt = checkedReceipt(file, row);
			if (!receipt) continue;
			cache.set(file, { stamp, row: receipt });
			receipts.push(receipt);
		} catch {
			cache.delete(file);
			const workItemIds = [named?.[1], receiptItemId].filter(
				(id): id is string => typeof id === "string" && UUID_RE.test(id),
			);
			invalid.push({
				file,
				workItemIds,
				reason: `Dispatcher receipt ${file} is unreadable or has invalid ownership fields. Restore the original receipt before recovering its run.`,
			});
		}
	}
	return { receipts, invalid };
}

export type OpenCodeTerminalEvidence =
	| { kind: "none" }
	| { kind: "incomplete"; sawStepStart: boolean }
	| { kind: "terminal_result"; finalMessage: string }
	| { kind: "terminal_error"; message: string; staleReceipt?: true };

/**
 * Reads the last detached OpenCode turn log for an Attempt so restart recovery
 * can tell whether the process stopped before a terminal result (for example,
 * right after `step_start`) or already emitted a terminal result or error.
 */
export function readOpenCodeTerminalEvidence(
	receipt: Receipt,
): OpenCodeTerminalEvidence {
	if (
		!receipt.session?.startsWith("opencode:") ||
		!receipt.repo ||
		!receipt.attemptId ||
		!UUID_RE.test(receipt.attemptId)
	)
		return { kind: "none" };
	const expectedSessionId = receipt.session.slice("opencode:".length);
	const directory = join(dirname(receipt.repo), receipt.attemptId);
	const turn = lastLaneOutputTurn(directory);
	if (turn === undefined) return { kind: "none" };
	const stdoutPath = join(directory, `stdout-${turn}.log`);
	if (!existsSync(stdoutPath)) return { kind: "none" };
	let raw: string;
	try {
		const size = statSync(stdoutPath).size;
		// Cap read at 4 MB from the tail so a huge log cannot stall a tick.
		const maxBytes = 4 * 1024 * 1024;
		if (size <= maxBytes) {
			raw = readFileSync(stdoutPath, "utf8");
		} else {
			const buffer = Buffer.alloc(maxBytes);
			const fd = openSync(stdoutPath, "r");
			try {
				readSync(fd, buffer, 0, buffer.length, size - buffer.length);
				raw = buffer.toString("utf8");
				const firstNewline = raw.indexOf("\n");
				if (firstNewline >= 0) raw = raw.slice(firstNewline + 1);
			} finally {
				closeSync(fd);
			}
		}
	} catch {
		return { kind: "none" };
	}
	let sawAnyEvent = false;
	let sawStepStart = false;
	let turnComplete = false;
	let identityMismatch = false;
	let streamError: string | undefined;
	let lastTextMessage: string | undefined;
	let finalMessage = "";
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (typeof event.type !== "string") continue;
		sawAnyEvent = true;
		if (typeof event.sessionID === "string") {
			if (event.sessionID !== expectedSessionId) {
				identityMismatch = true;
				break;
			}
		}
		const part = isRecord(event.part) ? event.part : undefined;
		if (event.type === "error") {
			streamError = JSON.stringify(event.error ?? event).slice(-24000);
		} else if (event.type === "step_start") {
			sawStepStart = true;
			turnComplete = false;
		} else if (event.type === "text" && !streamError) {
			const messageId =
				typeof part?.messageID === "string" ? part.messageID : undefined;
			if (lastTextMessage !== messageId) finalMessage = "";
			lastTextMessage = messageId;
			finalMessage = (
				finalMessage + (typeof part?.text === "string" ? part.text : "")
			).slice(-(MAX_LANE_FINAL_MESSAGE + 24_000));
		} else if (event.type === "step_finish") {
			const reason = typeof part?.reason === "string" ? part.reason : undefined;
			turnComplete = reason !== "tool-calls";
		}
	}
	if (identityMismatch)
		return {
			kind: "terminal_error",
			message: "OpenCode session identity differs from the admitted session",
			staleReceipt: true,
		};
	if (streamError) return { kind: "terminal_error", message: streamError };
	if (turnComplete && finalMessage.trim())
		return {
			kind: "terminal_result",
			finalMessage: boundLaneResultMessage(finalMessage, true),
		};
	if (sawStepStart || sawAnyEvent) return { kind: "incomplete", sawStepStart };
	return { kind: "none" };
}

export function orphanStopNote(receipt: Receipt, attempt: WorkAttempt): string {
	const outcome =
		attempt.outcome ??
		(["finished", "failed", "cancelled", "expired"].includes(
			attempt.runtimeState,
		)
			? attempt.runtimeState
			: attempt.finishedAt
				? "finished"
				: "lease elapsed");
	const note = `Recovered local run after Attempt ${attempt.id} ended (${outcome}).`;
	if (outcome === "succeeded") return note;
	let tail = "";
	if (receipt.repo && receipt.attemptId && UUID_RE.test(receipt.attemptId)) {
		const directory = join(dirname(receipt.repo), receipt.attemptId);
		// The turn that was running is the last one that wrote there.
		const path = join(
			directory,
			`stderr-${lastLaneOutputTurn(directory) ?? 0}.log`,
		);
		if (existsSync(path)) {
			const size = statSync(path).size;
			const buffer = Buffer.alloc(Math.min(size, 1200));
			const fd = openSync(path, "r");
			try {
				readSync(
					fd,
					buffer,
					0,
					buffer.length,
					Math.max(0, size - buffer.length),
				);
				tail = buffer.toString().trim();
			} finally {
				closeSync(fd);
			}
		}
	}
	return tail ? `${note} stderr tail: ${tail}` : note;
}
