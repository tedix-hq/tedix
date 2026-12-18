import {
	WorkAttemptCheckoutRepositorySchema,
	WorkAttemptCliRouteSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import { ListWorkItemRelationsResultSchema } from "@tedix/api-contract/schemas/work-item-graph";
import { cyan, dim, green, red, yellow } from "./format-colors";
import { type ColorMode, stripControlChars } from "./terminal";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkActivityEvent } from "@tedix/api-contract/schemas/work-activity";
import type { WorkContext } from "./work";
import { workErrorDetails, workErrorPayload } from "./work-error";
import { WORK_EXIT_FAIL, type BoardError } from "./work-identity";

// ─── Output ──────────────────────────────────────────────────────────────────

export function fail(
	ctx: WorkContext,
	error: BoardError,
	humanLine: string,
): number {
	const details = workErrorDetails(error, ctx.errorWorkItemId);
	if (ctx.json) {
		console.log(JSON.stringify(workErrorPayload(error, ctx.errorWorkItemId)));
	} else {
		console.error(
			`[${stripControlChars(details.reason)}] ${stripControlChars(humanLine)}`,
		);
		const currentVersion = error.data?.currentWorkItemVersion;
		if (error.code === "CONFLICT" && typeof currentVersion === "number") {
			const changes = Array.isArray(error.data?.changes)
				? error.data.changes.filter(isRecord).map((change) => {
						const fields = Array.isArray(change.changedFields)
							? change.changedFields
									.filter((field): field is string => typeof field === "string")
									.map(stripControlChars)
							: [];
						const eventType =
							typeof change.eventType === "string"
								? stripControlChars(change.eventType)
								: "Work changed";
						return fields.length
							? `${eventType} (${fields.join(", ")})`
							: eventType;
					})
				: [];
			console.error(
				`Current Work version: ${currentVersion}${
					changes.length ? `; changes: ${[...new Set(changes)].join("; ")}` : ""
				}`,
			);
		}
		if (
			!humanLine.includes("`tedix ") &&
			!humanLine.includes(" tedix work start ")
		)
			for (const command of details.nextCommands)
				console.error(`Next: ${stripControlChars(command)}`);
		if (details.hint) console.error(`Hint: ${stripControlChars(details.hint)}`);
	}
	return WORK_EXIT_FAIL;
}

export function ok(
	ctx: WorkContext,
	value: unknown,
	render: () => void,
): number {
	if (ctx.json) {
		if (ctx.onJsonSuccess) ctx.onJsonSuccess(value);
		else console.log(JSON.stringify(value));
	} else render();
	return 0;
}

function shortId(id: unknown): string {
	return typeof id === "string" && id.length >= 8 ? id.slice(0, 8) : "—";
}

export function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function itemsFromList(value: unknown): Record<string, unknown>[] {
	const rows =
		isRecord(value) && Array.isArray(value.data)
			? value.data
			: Array.isArray(value)
				? value
				: [];
	return rows.filter(isRecord);
}

export function dispositionPaint(
	disposition: string,
	color: ColorMode,
): string {
	if (disposition === "completed") return green(disposition, color);
	if (disposition === "cancelled") return red(disposition, color);
	if (disposition === "proposed") return yellow(disposition, color);
	return cyan(disposition, color);
}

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
export function workItemHolderLabel(active: unknown): string {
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

const MIN_TITLE_WIDTH = 16;
const READINESS_RESERVE = 24;
const MAX_WAITING_WIDTH = 52;

/** Title column width: the longest title when piped, else what the terminal leaves. */
function titleColumnWidth(
	titles: string[],
	width: number | undefined,
	fixed: number,
): number {
	const longest = Math.max(5, ...titles.map((t) => t.length));
	if (width === undefined) return longest;
	return Math.min(longest, Math.max(MIN_TITLE_WIDTH, width - fixed));
}

/**
 * Titles print in full when `width` is undefined (piped output) and shrink to
 * fit when it is a terminal width.
 */
export function renderWorkItemsTable(
	items: Record<string, unknown>[],
	color: ColorMode,
	width?: number,
): string {
	if (items.length === 0) return dim("No work items.", color);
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
	// id 8 + kind 13 + disposition 11 + risk 8 + priority 8 + holder 22, each
	// followed by two spaces.
	const fixed =
		8 +
		13 +
		11 +
		8 +
		8 +
		22 +
		6 * 2 +
		(withReadiness ? READINESS_RESERVE + 2 + waitingWidth + 2 : 0);
	const titleWidth = titleColumnWidth(
		items.map((item) => String(item.title ?? "")),
		width,
		fixed,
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
		const title = truncate(String(item.title ?? ""), titleWidth);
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
	const reason =
		typeof readiness.reason === "string" ? readiness.reason : "no reason given";
	return `${yellow(String(readiness.state ?? "not ready"), color)}: ${truncate(reason, 110)}`;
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

export function renderContextBrief(
	value: Record<string, unknown>,
	color: ColorMode,
): void {
	const item = isRecord(value.workItem) ? value.workItem : {};
	const comments = Array.isArray(value.comments)
		? value.comments.filter(isRecord)
		: [];
	const projections = Array.isArray(value.projections)
		? value.projections.filter(isRecord)
		: [];

	console.log(
		`${cyan(String(item.title ?? "(untitled)"), color)}  ${dim(shortId(item.id), color)}`,
	);
	console.log(
		`  ${String(item.workKind ?? "—")} · ${dispositionPaint(String(item.disposition ?? "—"), color)} · ${String(
			item.priority ?? "—",
		)} · owner ${shortId(item.accountableOwnerId)} · steward ${shortId(item.stewardId)}`,
	);
	if (item.reviewPolicy) console.log(`  Review policy: ${item.reviewPolicy}`);
	if (item.reviewerId) {
		console.log(
			`  reviewer ${String(item.reviewerType ?? "?")}:${shortId(item.reviewerId)}`,
		);
	}
	if (typeof item.description === "string" && item.description.trim()) {
		console.log(`\n${item.description.trim()}`);
	}

	if (projections.length > 0) {
		console.log(dim("\nLinked / projections:", color));
		for (const p of projections) {
			const ref = p.externalUrl || p.externalId || "";
			console.log(`  · ${String(p.provider ?? "?")}: ${String(ref)}`);
		}
	}

	const relationPage = ListWorkItemRelationsResultSchema.safeParse(
		value.relationPage,
	);
	if (relationPage.success && relationPage.data.relations.length > 0) {
		const { relations, truncated } = relationPage.data;
		console.log(dim("\nOutgoing relations:", color));
		for (const { relationType, toWorkItemId } of relations) {
			console.log(`  · ${relationType} ${toWorkItemId}`);
		}
		if (truncated)
			console.log(
				dim(`  Showing the newest ${relations.length} relations.`, color),
			);
	}

	const last = lastAttemptBrief(value.lastAttempt);
	if (last) {
		console.log(
			`\n${dim("Last attempt:", color)} ${last.outcome}${last.summary ? ` — ${last.summary}` : ""}`,
		);
		if (last.route) {
			const { executor, modelProvider, model } = last.route;
			console.log(
				`  Attempt route: ${metricLabel(executor)} · ${metricLabel(modelProvider)}/${metricLabel(model)}`,
			);
		}
		if (last.checkoutRepository)
			console.log(`  Lane checkout: ${last.checkoutRepository}`);
		if (last.runnerMetrics)
			console.log(
				`  Runner metrics: ${formatRunnerMetrics(last.runnerMetrics)}`,
			);
	}

	const readiness = readinessBrief(value.readiness);
	if (readiness) {
		console.log(
			`\n${dim("Readiness:", color)} ${readiness.state}${readiness.detail ? ` — ${readiness.detail}` : ""}`,
		);
	}

	const recent = comments.slice(-5);
	if (recent.length > 0) {
		const commentCount =
			typeof value.commentCount === "number"
				? value.commentCount
				: comments.length;
		console.log(
			dim(`\nRecent comments (${recent.length} of ${commentCount}):`, color),
		);
		for (const c of recent) {
			const body = stripControlChars(String(c.body ?? "")).replace(/\s+/g, " ");
			console.log(
				`  ${dim(`${shortId(c.id)} ${principalLabel(c.authorType, c.authorId)}`, color)} ${truncate(body, 100)} ${dim(timestampCell(c.createdAt), color)}`,
			);
		}
		console.log(
			dim(
				`  Full comments: tedix work comments ${String(item.id ?? "<id>")}`,
				color,
			),
		);
	}
}

const compactTokenCount = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumFractionDigits: 1,
});

function metricNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: undefined;
}

function metricLabel(value: unknown): string {
	return typeof value === "string"
		? stripControlChars(value).trim().replace(/\s+/g, " ")
		: "";
}

function formatWallTime(ms: number | undefined): string {
	if (ms === undefined) return "time unknown";
	const seconds = Math.floor(ms / 1_000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	if (hours > 0) return `${hours} h ${minutes % 60} m`;
	if (minutes > 0) return `${minutes} m ${seconds % 60} s`;
	return seconds === 0 && ms > 0 ? "<1 s" : `${seconds} s`;
}

function formatRunnerMetrics(metrics: Record<string, unknown>): string {
	const harness = metricLabel(metrics.harness) || metricLabel(metrics.tool);
	const model = metricLabel(metrics.modelId);
	const runner = [harness.charAt(0).toUpperCase() + harness.slice(1), model]
		.filter(Boolean)
		.join(" ");
	const tokens = (value: unknown) => {
		const count = metricNumber(value);
		return count === undefined
			? "unknown"
			: compactTokenCount.format(count).toLowerCase();
	};
	const cost = metricNumber(metrics.estimatedCostUsd);
	return [
		runner,
		`${tokens(metrics.tokensIn)} in / ${tokens(metrics.tokensOut)} out`,
		cost === undefined ? "cost unknown" : `$${cost.toFixed(2)}`,
		formatWallTime(metricNumber(metrics.wallTimeMs)),
	]
		.filter(Boolean)
		.join(" · ");
}

/**
 * How the newest Attempt ended and the reason it stored, so a failed run says
 * why on the task. The runner writes its reason first in the summary.
 */
function lastAttemptBrief(attempt: unknown): {
	outcome: string;
	summary: string | null;
	route?: ReturnType<typeof WorkAttemptCliRouteSchema.parse>;
	runnerMetrics?: Record<string, unknown>;
	checkoutRepository?: string;
} | null {
	if (!isRecord(attempt)) return null;
	const route = WorkAttemptCliRouteSchema.safeParse(attempt.route).data;
	return {
		outcome: String(attempt.outcome ?? attempt.runtimeState ?? "—"),
		...(route ? { route } : {}),
		checkoutRepository: WorkAttemptCheckoutRepositorySchema.safeParse(
			attempt.checkoutRepository,
		).data,
		...(isRecord(attempt.runnerMetrics)
			? { runnerMetrics: attempt.runnerMetrics }
			: {}),
		summary:
			typeof attempt.summary === "string" && attempt.summary.trim()
				? truncate(attempt.summary.trim().replace(/\s+/g, " "), 400)
				: null,
	};
}

/**
 * The readiness state and its blocking detail, so a wait such as an
 * unanswered run question is visible on the task instead of only in
 * `work readiness`.
 */
function readinessBrief(readiness: unknown): {
	state: string;
	detail: string | null;
} | null {
	if (!isRecord(readiness) || typeof readiness.state !== "string") return null;
	const reasons = Array.isArray(readiness.reasons)
		? readiness.reasons.filter(isRecord)
		: [];
	const detail =
		reasons
			.map((reason) => reason.detail)
			.filter(
				(entry): entry is string =>
					typeof entry === "string" && entry.trim() !== "",
			)
			.join("; ") || null;
	return { state: readiness.state, detail };
}

/**
 * Compact machine brief for `work context --json` — the SAME selection the
 * concise terminal renderer shows, as data. The raw board payload carries the
 * full description, metadata, provenance, and every comment — materially more
 * than the renderer shows for identical information. Agents wanting the raw row can call
 * `work.get_work_items_by_id` through native transport directly.
 */
export function contextBriefJson(value: Record<string, unknown>): unknown {
	const item = isRecord(value.workItem) ? value.workItem : {};
	const comments = Array.isArray(value.comments)
		? value.comments.filter(isRecord)
		: [];
	const projections = Array.isArray(value.projections)
		? value.projections.filter(isRecord)
		: [];
	const project = isRecord(value.project) ? value.project : null;
	const relationPage = ListWorkItemRelationsResultSchema.safeParse(
		value.relationPage,
	);
	return {
		id: item.id ?? null,
		orgId: item.orgId ?? null,
		version: item.version ?? null,
		parentWorkItemId: item.parentWorkItemId ?? null,
		executorType: item.executorType ?? null,
		executorId: item.executorId ?? null,
		startAt: item.startAt ?? null,
		deadline: item.deadline ?? null,
		workKind: item.workKind ?? null,
		disposition: item.disposition ?? null,
		riskLevel: item.riskLevel ?? null,
		reviewPolicy: item.reviewPolicy ?? null,
		handedInAt: item.handedInAt ?? null,
		reviewDueAt: item.reviewDueAt ?? null,
		reviewWorkItemId: item.reviewWorkItemId ?? null,
		priority: item.priority ?? null,
		title: item.title ?? null,
		projectId: item.projectId ?? null,
		projectName: project?.name ?? null,
		projectBrief:
			typeof project?.description === "string"
				? project.description.trim()
				: null,
		accountableOwnerId: item.accountableOwnerId ?? null,
		stewardId: item.stewardId ?? null,
		reviewerId: item.reviewerId ?? null,
		reviewerType: item.reviewerType ?? null,
		description:
			typeof item.description === "string" ? item.description.trim() : null,
		acceptanceContract: item.acceptanceContract ?? null,
		links: projections.map((p) => ({
			provider: p.provider ?? null,
			ref: p.externalUrl ?? p.externalId ?? null,
		})),
		...(relationPage.success && {
			relations: relationPage.data.relations,
			relationsTruncated: relationPage.data.truncated,
		}),
		lastAttempt: lastAttemptBrief(value.lastAttempt),
		readiness: readinessBrief(value.readiness),
		commentCount:
			typeof value.commentCount === "number"
				? value.commentCount
				: comments.length,
		recentComments: comments.slice(-5).map((c) => ({
			id: c.id ?? null,
			authorType: c.authorType ?? null,
			authorId: c.authorId ?? null,
			body: truncate(String(c.body ?? ""), 400),
			createdAt: c.createdAt ?? null,
		})),
	};
}

/** Short, column-friendly principal label: `agent:1a2b3c4d`. */
export function principalLabel(type: unknown, id: unknown): string {
	const rawId = typeof id === "string" ? stripControlChars(id).trim() : "";
	if (!rawId) return "—";
	const rawType =
		typeof type === "string" ? stripControlChars(type).trim() : "";
	const kind = rawType === "external_agent" ? "agent" : rawType || "?";
	return `${kind}:${rawId.length > 8 ? rawId.slice(0, 8) : rawId}`;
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
export function attemptSessionLabel(row: Record<string, unknown>): string {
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

/** `2026-08-28T18:00:00.000Z` → `2026-08-28 18:00` (16 visible columns). */
function timestampCell(value: unknown): string {
	if (typeof value !== "string" || value.length < 16) return "—";
	return `${value.slice(0, 10)} ${value.slice(11, 16)}`;
}
