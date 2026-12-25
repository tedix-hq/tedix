import type { WorkActivityEvent } from "@tedix/api-contract/schemas/work-activity";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { cyan, dim, green, red, yellow } from "./format-colors";
import { type ColorMode, stripControlChars, wrapDisplay } from "./terminal";
import {
	dispositionPaint,
	principalLabel,
	shortId,
	timestampCell,
	truncate,
} from "./work-format";

/** Pad a possibly-colorized cell to a visible width, ignoring ANSI length. */
function padCell(rawText: string, painted: string, width: number): string {
	const pad = Math.max(0, width - rawText.length);
	return painted + " ".repeat(pad);
}

/** Pad that never truncates — callers shorten deliberately. */
function padEnd(value: string, width: number): string {
	return value.length >= width ? value : value.padEnd(width);
}

/**
 * Who is holding a Work Item right now, in one short cell.
 *
 * An agent session key is the useful identity (`codex:…`, `claude-code:…`) and
 * the harness prefix is the part a reader scans, so the prefix survives and the
 * uuid is clipped. A tedi or an unkeyed executor falls back to its executor id.
 */
function workItemHolderLabel(active: unknown): string {
	if (!active || typeof active !== "object") return "—";
	const row = active as Record<string, unknown>;
	const session = typeof row.agentSession === "string" ? row.agentSession : "";
	if (session) {
		const [harness, id = ""] = session.split(":");
		return id ? `${harness}:${id.slice(0, 8)}` : truncate(session, 22);
	}
	const executor = typeof row.executorId === "string" ? row.executorId : "";
	return executor ? truncate(executor, 22) : "held";
}

/** Terminal width when stdout is a terminal; undefined when output is piped. */
export function terminalWidth(): number | undefined {
	if (process.stdout.isTTY !== true) return undefined;
	return process.stdout.columns || 80;
}

const MAX_WAITING_WIDTH = 52;

export function wrapWorkText(
	text: string,
	width?: number,
	indent = "",
): string {
	if (width === undefined) return text;
	if (width < indent.length + 2) indent = "";
	const clean = stripControlChars(text.replace(/\r/g, " "));
	return wrapDisplay(clean, width - indent.length)
		.map((line) => indent + line)
		.join("\n");
}

export function renderWorkHeading(
	id: string,
	item: Record<string, unknown>,
	color: ColorMode,
	width?: number,
): string {
	const disposition = String(item.disposition ?? "—");
	const title = String(item.title ?? "");
	const prefix = `${id}  ${disposition}`;
	const painted = `${id}  ${dispositionPaint(disposition, color)}`;
	if (width === undefined) return `${painted}  ${title}`;
	const cleanTitle = stripControlChars(title.replace(/\r/g, " "))
		.replace(/\s+/g, " ")
		.trim();
	if (Bun.stringWidth(`${prefix}  ${cleanTitle}`) <= width)
		return cleanTitle ? `${painted}  ${cleanTitle}` : painted;
	const heading =
		Bun.stringWidth(prefix) <= width ? painted : wrapWorkText(prefix, width);
	return cleanTitle
		? `${heading}\n${wrapWorkText(cleanTitle, width, "  ")}`
		: heading;
}

function renderWorkItemBlock(
	item: Record<string, unknown>,
	color: ColorMode,
	width: number,
): string {
	const holder = workItemHolderLabel(item.activeAttempt);
	const details = [
		String(item.workKind ?? "—"),
		`risk: ${String(item.riskLevel ?? "—")}`,
		`priority: ${String(item.priority ?? "—")}`,
	];
	if (holder !== "—") details.push(`holder: ${holder}`);
	const lines = [
		renderWorkHeading(shortId(item.id), item, color, width),
		dim(wrapWorkText(details.join(" · "), width, "  "), color),
	];
	if (typeof item.waiting === "string" && item.waiting)
		lines.push(wrapWorkText(`Waiting: ${item.waiting}`, width, "  "));
	if (isRecord(item.readiness)) {
		const ready = item.readiness.ready === true;
		const text = ready
			? "ready"
			: `${String(item.readiness.state ?? "not ready")}: ${readinessReason(item.readiness)}`;
		lines.push(
			(ready ? green : yellow)(wrapWorkText(text, width, "  "), color),
		);
	}
	return lines.join("\n");
}

export function renderWorkItems(
	items: Record<string, unknown>[],
	color: ColorMode,
	width?: number,
): string {
	if (items.length === 0) return dim("No work items.", color);
	if (width !== undefined)
		return items
			.map((item) => renderWorkItemBlock(item, color, width))
			.join("\n");
	// Servers from before list readiness send rows without it.
	const withReadiness = items.some((item) => "readiness" in item);
	const waitingWidth = withReadiness
		? Math.min(
				MAX_WAITING_WIDTH,
				Math.max(
					"WAITING".length,
					...items.map((item) => String(item.waiting ?? "").length),
				),
			)
		: 0;
	const titleWidth = Math.max(
		5,
		...items.map((item) => String(item.title ?? "").length),
	);
	const lines = [
		dim(
			`${"ID".padEnd(8)}  ${"KIND".padEnd(13)}  ${"DISPOSITION".padEnd(11)}  ${"RISK".padEnd(8)}  ${"PRIORITY".padEnd(8)}  ${"HOLDER".padEnd(22)}  ${withReadiness ? `${"TITLE".padEnd(titleWidth)}  ${"WAITING".padEnd(waitingWidth)}  READINESS` : "TITLE"}`,
			color,
		),
	];
	for (const item of items) {
		const id = shortId(item.id).padEnd(8);
		const kind = String(item.workKind ?? "—").padEnd(13);
		const rawDisposition = String(item.disposition ?? "—");
		const disposition = padCell(
			rawDisposition,
			dispositionPaint(rawDisposition, color),
			11,
		);
		const risk = String(item.riskLevel ?? "—").padEnd(8);
		const priority = String(item.priority ?? "—").padEnd(8);
		const holder = padEnd(workItemHolderLabel(item.activeAttempt), 22);
		const title = String(item.title ?? "");
		lines.push(
			withReadiness
				? `${id}  ${kind}  ${disposition}  ${risk}  ${priority}  ${holder}  ${padEnd(title, titleWidth)}  ${padEnd(typeof item.waiting === "string" ? truncate(item.waiting, waitingWidth) : "", waitingWidth)}  ${readinessCell(item.readiness, color)}`
				: `${id}  ${kind}  ${disposition}  ${risk}  ${priority}  ${holder}  ${title}`,
		);
	}
	return lines.join("\n");
}

/** `ready`, or the readiness state and its one-line reason; blank when not accepted. */
function readinessCell(readiness: unknown, color: ColorMode): string {
	if (!isRecord(readiness)) return "";
	if (readiness.ready === true) return green("ready", color);
	return `${yellow(String(readiness.state ?? "not ready"), color)}: ${truncate(readinessReason(readiness), 110)}`;
}

function readinessReason(readiness: Record<string, unknown>): string {
	return typeof readiness.reason === "string"
		? readiness.reason
		: "no reason given";
}

/** The count line under an accepted list, from the readiness check runners use. */
export function renderReadinessCounts(counts: Record<string, unknown>): string {
	const ready = Number(counts.ready ?? 0);
	const notReady = Number(counts.notReady ?? 0);
	const breakdown = isRecord(counts.notReadyByReason)
		? Object.entries(counts.notReadyByReason)
				.sort(
					([a, aCount], [b, bCount]) =>
						Number(bCount) - Number(aCount) || a.localeCompare(b),
				)
				.map(([reason, count]) => `${count} ${reason.replaceAll("_", " ")}`)
				.join(", ")
		: "";
	return `Readiness: ${ready} ready, ${notReady} not ready of ${ready + notReady} accepted${counts.truncated === true ? " (first 500 evaluated)" : ""}.${breakdown ? ` Not-ready reasons: ${breakdown}.` : ""}`;
}

/** Evidence dispositions paint differently from Work Item dispositions. */
function evidencePaint(disposition: string, color: ColorMode): string {
	if (disposition === "accepted") return green(disposition, color);
	if (disposition === "rejected") return red(disposition, color);
	if (disposition === "pending") return yellow(disposition, color);
	return dim(disposition, color);
}

export function renderWorkEvidenceTable(
	rows: Record<string, unknown>[],
	color: ColorMode,
): string {
	if (rows.length === 0) return dim("No evidence.", color);
	const lines = [
		dim(
			`${"ID".padEnd(8)}  ${"CLAIM".padEnd(19)}  ${"KIND".padEnd(13)}  ${"DISPOSITION".padEnd(11)}  ${"SUBMITTED BY".padEnd(16)}  ${"REVIEWED BY".padEnd(16)}  URI`,
			color,
		),
	];
	for (const row of rows) {
		const id = shortId(row.id).padEnd(8);
		const claim = truncate(String(row.claimKey ?? "—"), 19).padEnd(19);
		const kind = truncate(String(row.kind ?? "—"), 13).padEnd(13);
		const rawDisposition = String(row.disposition ?? "—");
		const disposition = padCell(
			rawDisposition,
			evidencePaint(rawDisposition, color),
			11,
		);
		const submitter = truncate(
			principalLabel(row.submittedByType, row.submittedById),
			16,
		).padEnd(16);
		const reviewer = truncate(
			principalLabel(row.reviewedByType, row.reviewedById),
			16,
		).padEnd(16);
		const uri = truncate(String(row.uri ?? "—"), 60);
		lines.push(
			`${id}  ${claim}  ${kind}  ${disposition}  ${submitter}  ${reviewer}  ${uri}`,
		);
	}
	return lines.join("\n");
}

/**
 * The session that ran an attempt. `externalSessionKey` is the human-meaningful
 * one (`<harness>:<session-id>`); `executorSessionId` is its uuid. Prefer the
 * key, fall back to the uuid, and say so plainly when neither is present.
 */
function attemptSessionLabel(row: Record<string, unknown>): string {
	const key = row.externalSessionKey;
	if (typeof key === "string" && key.trim()) return key.trim();
	const id = row.executorSessionId;
	if (typeof id === "string" && id.trim()) return shortId(id);
	return "—";
}

export function renderWorkAttemptsTable(
	rows: Record<string, unknown>[],
	color: ColorMode,
): string {
	if (rows.length === 0) return dim("No attempts.", color);
	const lines = [
		dim(
			`${"ID".padEnd(8)}  ${"#".padEnd(3)}  ${"STATE".padEnd(10)}  ${"OUTCOME".padEnd(10)}  ${"EXECUTOR".padEnd(16)}  ${"SESSION".padEnd(20)}  ${"STARTED".padEnd(16)}  HEARTBEAT`,
			color,
		),
	];
	for (const row of rows) {
		const id = shortId(row.id).padEnd(8);
		const number = String(row.attemptNumber ?? "—").padEnd(3);
		const state = String(row.runtimeState ?? "—").padEnd(10);
		const outcome = String(row.outcome ?? "—").padEnd(10);
		const executor = truncate(
			principalLabel(row.executorType, row.executorId),
			16,
		).padEnd(16);
		// Several agent sessions share one external-agent principal, so EXECUTOR
		// alone cannot say WHO ran an attempt — five orphaned attempts were
		// unattributable for exactly this reason. The row already carries the
		// answer; it just was not shown.
		const session = truncate(attemptSessionLabel(row), 20).padEnd(20);
		const started = timestampCell(row.startedAt).padEnd(16);
		const heartbeat = timestampCell(row.heartbeatAt);
		lines.push(
			`${id}  ${number}  ${state}  ${outcome}  ${executor}  ${session}  ${started}  ${heartbeat}`,
		);
	}
	return lines.join("\n");
}

export function renderWorkEventsTable(
	rows: Record<string, unknown>[],
	color: ColorMode,
): string {
	if (rows.length === 0) return dim("No events.", color);
	const lines = [
		dim(
			`${"SEQ".padEnd(6)}  ${"EVENT".padEnd(28)}  ${"ACTOR".padEnd(16)}  ${"ATTEMPT".padEnd(8)}  OCCURRED`,
			color,
		),
	];
	for (const row of rows) {
		const sequence = String(row.sequence ?? "—").padEnd(6);
		const eventType = truncate(String(row.eventType ?? "—"), 28).padEnd(28);
		const actor = truncate(
			principalLabel(row.actorType, row.actorId),
			16,
		).padEnd(16);
		const attempt = shortId(row.attemptId).padEnd(8);
		lines.push(
			`${sequence}  ${eventType}  ${actor}  ${attempt}  ${timestampCell(row.occurredAt)}`,
		);
	}
	return lines.join("\n");
}

/** Full Work comments: a header line per comment, then its whole body indented. */
export function renderWorkComments(
	rows: Record<string, unknown>[],
	color: ColorMode,
): string {
	if (rows.length === 0) return dim("No comments.", color);
	return rows
		.map((row) => {
			const header = `${cyan(stripControlChars(String(row.id ?? "—")), color)}  ${principalLabel(row.authorType, row.authorId)}  ${dim(`${timestampCell(row.createdAt)} UTC`, color)}`;
			const body = stripControlChars(String(row.body ?? ""))
				.split("\n")
				.map((line) => `  ${line}`)
				.join("\n");
			return `${header}\n${body}`;
		})
		.join("\n\n");
}

export function renderWorkActivity(
	events: WorkActivityEvent[],
	color: ColorMode,
): string {
	if (events.length === 0) return dim("No Work activity.", color);
	return events
		.map((event) => {
			const title = stripControlChars(event.workItemTitle).replace(/\s+/g, " ");
			return `${timestampCell(event.createdAt)} UTC  ${stripControlChars(event.eventType)}  ${shortId(event.workItemId)}  ${title}`;
		})
		.join("\n");
}
