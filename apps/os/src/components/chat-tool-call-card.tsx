import { asString } from "./chat-card-data";
import {
	describeToolCall,
	explainToolRefusal,
} from "@/lib/chat-structured-content";
import { CaretRight, Check, Warning, Wrench } from "@phosphor-icons/react";
import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { formatDurationMs } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { cn } from "@/lib/utils";

/** Compact previews (args/result/error) are clamped to this many characters. */
const PREVIEW_MAX_LENGTH = 160;

/**
 * One-line preview of an arbitrary payload value. Strings render verbatim
 * (whitespace collapsed); everything else is JSON. Returns null for
 * empty/absent values so callers can skip the row entirely — the Home tool
 * event path persists NO args/result previews, so null is the common case.
 *
 * The value is tool-authored, so it goes through `sanitizeUntrustedText`
 * BEFORE the clamp: stripping afterwards would let an invisible control eat
 * budget the operator never sees, and a control cut in half by the clamp is
 * still a control.
 */
export function compactPreview(
	value: unknown,
	max: number = PREVIEW_MAX_LENGTH,
): string | null {
	if (value === null || value === undefined) return null;
	let text: string;
	if (typeof value === "string") {
		text = value;
	} else {
		try {
			text = JSON.stringify(value) ?? String(value);
		} catch {
			text = String(value);
		}
	}
	text = sanitizeUntrustedText(text).replace(/\s+/g, " ").trim();
	if (!text) return null;
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// ---------------------------------------------------------------------------
// Tool-call state reducer
// ---------------------------------------------------------------------------

type ToolCallStatus = "running" | "completed" | "failed";

export type ToolCallState = {
	toolCallId: string;
	/** Tool name from the event payload; "tool" until a frame carries one. */
	name: string;
	appSlug: string | null;
	status: ToolCallStatus;
	runId: string | null;
	/** The Home path persists no previews — these stay null there. */
	argsPreview: string | null;
	resultPreview: string | null;
	errorPreview: string | null;
	startedAt: string | null;
	endedAt: string | null;
	/** Derivable only when both started and terminal frames were seen. */
	durationMs: number | null;
};

export const TOOL_EVENT_KINDS: ReadonlySet<string> = new Set([
	"tool.started",
	"tool.completed",
	"tool.failed",
]);

function deriveDurationMs(
	startedAt: string | null,
	endedAt: string | null,
): number | null {
	if (!startedAt || !endedAt) return null;
	const start = Date.parse(startedAt);
	const end = Date.parse(endedAt);
	if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
	return end - start;
}

/**
 * Folds an event feed into per-tool-call state keyed by `toolCallId`
 * (insertion-ordered by first appearance). Idempotent under re-delivery —
 * event ids are deterministic per (kind, toolCallId), so replaying a frame is
 * a plain overwrite. Out-of-order safe: a terminal frame arriving before its
 * `tool.started` wins on status; the late `tool.started` only backfills
 * startedAt/name/args. `toolCallId` is read from the top-level column when the
 * feed came from `readRunEvents`, falling back to `payload.toolCallId` — the
 * the stream row only carries it inside the payload.
 */
export function mergeToolEvents(
	frames: readonly RuntimeStreamEvent[],
): Map<string, ToolCallState> {
	const byCall = new Map<string, ToolCallState>();
	for (const frame of frames) {
		if (!TOOL_EVENT_KINDS.has(frame.kind)) continue;
		const payload: Record<string, unknown> = frame.payload ?? {};
		const toolCallId = frame.toolCallId ?? asString(payload.toolCallId);
		if (!toolCallId) continue;
		let state = byCall.get(toolCallId);
		if (!state) {
			state = {
				toolCallId,
				name: "tool",
				appSlug: null,
				status: "running",
				runId: null,
				argsPreview: null,
				resultPreview: null,
				errorPreview: null,
				startedAt: null,
				endedAt: null,
				durationMs: null,
			};
			byCall.set(toolCallId, state);
		}
		const name = asString(payload.name);
		if (name) state.name = name;
		const appSlug = asString(payload.appSlug);
		if (appSlug) state.appSlug = appSlug;
		if (frame.runId) state.runId = frame.runId;
		if (frame.kind === "tool.started") {
			// Never downgrade a terminal status on out-of-order arrival.
			state.startedAt = frame.createdAt;
			if ("args" in payload) {
				state.argsPreview = compactPreview(payload.args);
			}
		} else {
			state.status = frame.kind === "tool.completed" ? "completed" : "failed";
			state.endedAt = frame.createdAt;
			if (frame.kind === "tool.completed" && "result" in payload) {
				state.resultPreview = compactPreview(payload.result);
			}
			if (frame.kind === "tool.failed") {
				state.errorPreview =
					compactPreview(payload.error) ?? compactPreview(payload.result);
			}
		}
		state.durationMs = deriveDurationMs(state.startedAt, state.endedAt);
	}
	return byCall;
}

/**
 * Chronological order for the live tool-card block: earliest activity first
 * (startedAt, else endedAt for calls whose start frame never arrived),
 * insertion order preserved on ties.
 */
export function sortToolStates(
	states: Iterable<ToolCallState>,
): ToolCallState[] {
	return [...states].sort((a, b) => {
		const at = Date.parse(a.startedAt ?? a.endedAt ?? "") || 0;
		const bt = Date.parse(b.startedAt ?? b.endedAt ?? "") || 0;
		return at - bt;
	});
}

/**
 * Prunes tool frames of runs that have LEFT the active set — a completed
 * run's durable evidence lives in the transcript and run detail, so its live
 * cards must not accumulate below fresh messages in a long-lived tab.
 * `seenActive` (mutated) tracks which runs were ever observed active so a
 * not-yet-listed streaming run is never pruned prematurely. Returns whether
 * any frame was dropped.
 */
export function pruneDepartedRunFrames(
	frames: Map<string, RuntimeStreamEvent>,
	seenActive: Set<string>,
	activeRunIds: readonly string[],
): boolean {
	const active = new Set(activeRunIds);
	for (const runId of activeRunIds) seenActive.add(runId);
	let changed = false;
	// Deleting the current entry mid-iteration is safe for Set iterators.
	for (const runId of seenActive) {
		if (active.has(runId)) continue;
		seenActive.delete(runId);
		for (const [id, frame] of frames) {
			if (frame.runId === runId) {
				frames.delete(id);
				changed = true;
			}
		}
	}
	return changed;
}

// ---------------------------------------------------------------------------
// <ToolCallCard/> and <WorkTraceCard/>
// ---------------------------------------------------------------------------

/** Raw text longer than this folds behind "Show raw output". */
const RAW_FOLD_LENGTH = 80;

const TOOL_STATUS_LABEL: Record<ToolCallStatus, string> = {
	running: "Running",
	completed: "Done",
	failed: "Didn't finish",
};

/** One raw value inside a tool row's details, long text folded. */
function RawValue({ label, value }: { label: string; value: string }) {
	const [full, setFull] = useState(false);
	const text = sanitizeUntrustedText(value);
	const folded = !full && text.length > RAW_FOLD_LENGTH;
	return (
		<div className="grid min-w-0 gap-0.5">
			<Text as="span" role="caption" tone="secondary">
				{label}
			</Text>
			<Text
				as="span"
				role="caption"
				tone="mono-secondary"
				className="break-all"
			>
				{folded ? `${text.slice(0, RAW_FOLD_LENGTH - 1)}…` : text}
			</Text>
			{folded ? (
				<Button
					type="button"
					variant="ghost"
					size="xs"
					className="w-fit"
					onClick={() => setFull(true)}
				>
					Show raw output
				</Button>
			) : null}
		</div>
	);
}

/**
 * One tool call as a plain-English row. The protocol name, app, input,
 * output and error stay behind the row's own "Details", closed by default.
 * Identity is `toolCallId`, so key the list on it.
 */
export function ToolCallCard({ tool }: { tool: ToolCallState }) {
	const name = sanitizeUntrustedText(tool.name).trim();
	const raw = [
		{ label: "Tool", value: name },
		tool.appSlug ? { label: "App", value: tool.appSlug } : null,
		tool.argsPreview ? { label: "Input", value: tool.argsPreview } : null,
		tool.status === "completed" && tool.resultPreview
			? { label: "Output", value: tool.resultPreview }
			: null,
		tool.status === "failed" && tool.errorPreview
			? { label: "Error", value: tool.errorPreview }
			: null,
	].filter((entry): entry is { label: string; value: string } => !!entry);
	const refusal =
		tool.status === "failed" ? explainToolRefusal(tool.errorPreview) : null;
	return (
		<li
			data-slot="tool-call-card"
			data-tool-status={tool.status}
			className="flex w-full min-w-0 justify-start"
		>
			<Collapsible className="flex min-w-0 max-w-full flex-1 flex-col px-1.5 py-0.5 text-kumo-subtle">
				<span className="flex min-w-0 items-center gap-2">
					{/* Decorative: the status text beside it names the state. */}
					<span
						aria-hidden="true"
						className="flex size-5 shrink-0 items-center justify-center"
					>
						{tool.status === "running" ? (
							<Loader size={13} />
						) : tool.status === "failed" ? (
							<Warning size={13} />
						) : (
							<Check size={13} />
						)}
					</span>
					<Text as="span" truncate className="min-w-0 flex-1">
						{name ? describeToolCall(name) : "Tool action"}
					</Text>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="shrink-0 tabular-nums"
					>
						{TOOL_STATUS_LABEL[tool.status]}
						{tool.durationMs !== null
							? ` · ${formatDurationMs(tool.durationMs)}`
							: ""}
					</Text>
					<CollapsibleTrigger
						data-slot="tool-call-details-toggle"
						className="min-h-6 shrink-0 px-1 py-0"
					>
						<Text as="span" role="caption" tone="secondary">
							Details
						</Text>
					</CollapsibleTrigger>
				</span>
				{refusal ? (
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="py-0.5 pl-7"
						data-slot="tool-call-refusal"
					>
						{refusal.reason} {refusal.nextStep}
					</Text>
				) : null}
				<CollapsibleContent>
					<div className="grid min-w-0 gap-1.5 py-1 pl-7">
						{raw.map((entry) => (
							<RawValue
								key={entry.label}
								label={entry.label}
								value={entry.value}
							/>
						))}
					</div>
				</CollapsibleContent>
			</Collapsible>
		</li>
	);
}

/** "Used 3 tools · 1 didn't finish" — never a protocol name or an error. */
function workTraceLabel(tools: readonly ToolCallState[]): string {
	const count = tools.length;
	const noun = `tool${count === 1 ? "" : "s"}`;
	const running = tools.some((tool) => tool.status === "running");
	const failed = tools.filter((tool) => tool.status === "failed").length;
	const head = running ? `Using ${count} ${noun}…` : `Used ${count} ${noun}`;
	return failed ? `${head} · ${failed} didn't finish` : head;
}

/**
 * All of a reply's tool calls behind one quiet line. Only the person opens
 * it: not a running call, not a failure.
 */
export function WorkTraceCard({ tools }: { tools: readonly ToolCallState[] }) {
	const [open, setOpen] = useState(false);
	const running = tools.some((tool) => tool.status === "running");
	return (
		<li
			data-slot="work-trace-card"
			className="flex w-full min-w-0 justify-start"
		>
			<Collapsible
				open={open}
				onOpenChange={setOpen}
				className="min-w-0 max-w-full"
			>
				<CollapsibleTrigger className="min-h-7 gap-1.5 px-1.5 py-0.5">
					{running ? (
						<Loader size={13} aria-hidden />
					) : (
						<Wrench size={13} aria-hidden />
					)}
					<Text as="span" role="label" tone="secondary" truncate>
						{workTraceLabel(tools)}
					</Text>
					<CaretRight
						size={12}
						className={cn(
							"shrink-0 transition-transform motion-reduce:transition-none",
							open && "rotate-90",
						)}
						aria-hidden
					/>
				</CollapsibleTrigger>
				<CollapsibleContent>
					<ul
						aria-label="Tools used"
						className="m-0 ml-3 grid list-none gap-0.5 border-kumo-hairline border-l p-0 pl-1.5"
					>
						{tools.map((tool) => (
							<ToolCallCard key={tool.toolCallId} tool={tool} />
						))}
					</ul>
				</CollapsibleContent>
			</Collapsible>
		</li>
	);
}
