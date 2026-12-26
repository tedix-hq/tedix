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

const MAX_STATE_WIDTH = 40;

/** Where one item stands, in a few words: who runs it, or what it waits for. */
function workItemState(item: Record<string, unknown>): string {
	const holder = workItemHolderLabel(item.activeAttempt);
	if (holder !== "—") return `running: ${holder}`;
	if (typeof item.waiting === "string" && item.waiting)
		return `waits for ${item.waiting
			.replace(/\b([0-9a-f]{8})-[0-9a-f-]{27}\b/gi, "$1")
			.replace(/(\d{4}-\d\d-\d\d)T(\d\d:\d\d)\S*/, "$1 $2")}`;
	if (isRecord(item.readiness) && item.readiness.ready === true) return "ready";
	return String(item.disposition ?? "—");
}

function statePaint(state: string, color: ColorMode): string {
	if (state === "ready") return green(state, color);
	if (state.startsWith("waits for ")) return yellow(state, color);
	if (state.startsWith("running")) return cyan(state, color);
	return dispositionPaint(state, color);
}

/** Two lines per item in a terminal, one row per item when piped. */
export function renderWorkItems(
	items: Record<string, unknown>[],
	color: ColorMode,
	width?: number,
): string {
	if (items.length === 0) return dim("No work items.", color);
	const rows = items.map((item) => ({
		id: shortId(item.id),
		priority: String(item.priority ?? "—"),
		state: truncate(
			stripControlChars(workItemState(item)).replace(/\s+/g, " "),
			MAX_STATE_WIDTH,
		),
		title: stripControlChars(String(item.title ?? "").replace(/\r/g, " "))
			.replace(/\s+/g, " ")
			.trim(),
	}));
	if (width !== undefined)
		return rows
			.map(({ id, priority, state, title }) => {
				const [first = "", ...rest] = wrapWorkText(
					title,
					Math.max(1, width - 10),
				).split("\n");
				return [
					`${cyan(id, color)}  ${first}`,
					...rest.map((line) => `          ${line}`),
					...wrapWorkText(`${priority} · ${state}`, width - 10)
						.split("\n")
						.map((line) => `          ${dim(line, color)}`),
				].join("\n");
			})
			.join("\n");
	const stateWidth = Math.max(5, ...rows.map(({ state }) => state.length));
	return [
		dim(
			`${"ID".padEnd(8)}  ${"PRIORITY".padEnd(8)}  ${"STATE".padEnd(stateWidth)}  TITLE`,
			color,
		),
		...rows.map(
			({ id, priority, state, title }) =>
				`${id.padEnd(8)}  ${priority.padEnd(8)}  ${padCell(state, statePaint(state, color), stateWidth)}  ${title}`,
		),
	].join("\n");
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
