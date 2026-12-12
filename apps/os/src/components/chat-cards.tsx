import { ApprovalDecisionCopy } from "@/components/approval-decision-copy";
import { JsonDetails } from "@/components/chat-structured-content";
import {
	describeToolCall,
	explainToolRefusal,
} from "@/lib/chat-structured-content";
import {
	ArrowCounterClockwise,
	CaretRight,
	Check,
	Info,
	Play,
	ShieldWarning,
	StopCircle,
	TreeStructure,
	Warning,
	Wrench,
	X,
} from "@phosphor-icons/react";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime";
import type {
	HomeRun,
	HomeRunSet,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import type { ComponentType, ReactNode } from "react";
import { useState } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Surface } from "@/components/kumo/surface";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { useOsFormattingPreferences, sentenceCase } from "@/lib/format";
import {
	absoluteTime,
	formatDurationBetween,
	formatDurationMs,
	relativeTime,
} from "@/lib/time";
import {
	DELEGATION_IDLE_NOTICE_AFTER_MS,
	plainFailure,
	plainRuntimeLabel,
	shortAge,
	type DelegationLiveState,
	type DelegationStep,
} from "@/lib/delegation-activity";
import { useCreditShare } from "@/lib/use-credit-share";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { cn } from "@/lib/utils";
import { OS_COPY } from "@/shared/os-copy";
import {
	homeDelegationApprovalId,
	isHomeDelegationApprovalId,
} from "@tedix/api-contract/utils/home-delegation-approval";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	type DelegationResolutionAction,
	delegationResolutionAction,
} from "@tedix/api-contract/utils/delegation-resolution-claim";

// UNTRUSTED TEXT. Every string these cards render that an MCP server or a tool
// authored — tool name, app slug, arg/result/error preview, approval summary,
// operator question, delegated-tedi label, activity label — goes through
// `sanitizeUntrustedText` AT THE RENDER SITE. Not at construction: these
// components are exported and a caller can hand them state built anywhere, so
// the render is the only point that cannot be bypassed. `ChatMarkdown` is the
// other half of the same chokepoint for the markdown path.

// ---------------------------------------------------------------------------
// Shared pure helpers (exported for tests)
// ---------------------------------------------------------------------------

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

function asString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

// Injectable-link seam shared by every run chip. Tests can pass a stub when
// rendering without a RouterProvider.
export type CardRunLinkProps = {
	to: "/work/runs/$runId" | "/work/executions/$runId";
	params: { runId: string };
	search?: { branch?: string };
	className?: string;
	title?: string;
	"aria-label"?: string;
	children?: ReactNode;
};
const DefaultCardRunLink: ComponentType<CardRunLinkProps> = OsRouterLink;

/** THE run linkage chip — used by chat bubbles and every live card. */
export function RunLinkChip({
	runId,
	label = "Run details",
	LinkComponent = DefaultCardRunLink,
}: {
	runId: string;
	label?: string;
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	return (
		<LinkComponent
			to="/work/runs/$runId"
			params={{ runId }}
			title={`Open run ${runId}`}
			aria-label={`Open ${label.toLowerCase()} for run ${runId}`}
			className="no-underline"
		>
			<Badge variant="outline">
				{label}
				<CaretRight size={11} aria-hidden />
			</Badge>
		</LinkComponent>
	);
}

/** Home/kernel execution linkage; never feed these ids to the skill-run route. */
function ExecutionLinkChip({
	runId,
	branch,
	label = "View execution",
	appearance = "chip",
	LinkComponent = DefaultCardRunLink,
}: {
	runId: string;
	branch?: string;
	label?: string;
	appearance?: "chip" | "inline";
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	return (
		<LinkComponent
			to="/work/executions/$runId"
			params={{ runId }}
			search={branch ? { branch } : undefined}
			title={`Open Home execution ${runId}`}
			aria-label={`Open ${label.toLowerCase()} for Home run ${runId}`}
			className={
				appearance === "chip"
					? "no-underline"
					: "inline-flex items-center gap-0.5 text-kumo-subtle type-tedix-caption no-underline hover:text-kumo-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus min-h-8 rounded-md px-1 max-sm:min-h-11 coarse:min-h-11"
			}
		>
			{appearance === "chip" ? (
				<Badge variant="outline">
					{label}
					<CaretRight size={11} aria-hidden />
				</Badge>
			) : (
				<>
					{label}
					<CaretRight size={11} aria-hidden />
				</>
			)}
		</LinkComponent>
	);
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
// Status chips
// ---------------------------------------------------------------------------

const RUN_STATUS_VARIANTS: Record<TediRunStatus, BadgeVariant> = {
	queued: "info",
	running: "info",
	completed: "success",
	failed: "error",
	canceled: "secondary",
	requires_approval: "warning",
};

export function RunStatusChip({ status }: { status: TediRunStatus }) {
	return (
		<Badge
			variant={RUN_STATUS_VARIANTS[status] ?? "secondary"}
			data-status={status}
		>
			{sentenceCase(status)}
		</Badge>
	);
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

// ---------------------------------------------------------------------------
// <DelegationWorkCard/>
// ---------------------------------------------------------------------------

export type DelegationWork = {
	/** Parent Home run id — the cancel/steer/retry target. */
	runId: string;
	childRunId: string | null;
	delegatedTediId: string | null;
	status: TediRunStatus;
	/** Activity or failure reason from the durable parent run, in plain words. */
	activityLabel?: string | null;
	/** The runtime's own failure record, kept for a hover title. */
	failure?: { reason: string | null; error: string | null } | null;
	/**
	 * How a terminal run that produced no result should read: `needs_you` when
	 * the worker was blocked on something only the person can connect or
	 * allow, `blocked` when it stopped before producing anything.
	 */
	outcome?: "needs_you" | "blocked" | null;
	/**
	 * `metadata.delegationProof` on the parent run: the kernel's verdict on the
	 * delegated result's evidence. Rendered as a chip, never as prose — the
	 * assistant body no longer carries proof notes.
	 */
	proof?: DelegationProof | null;
	/**
	 * Timing and usage of the parent run plus the delegated run's own settled
	 * charge, for live progress and the summary.
	 */
	timing?: Pick<
		HomeRun,
		| "progress"
		| "createdAt"
		| "startedAt"
		| "completedAt"
		| "updatedAt"
		| "usage"
		| "settledCharge"
	>;
};

type DelegationProof = { verdict: string; note: string | null };

/** Reads `metadata.delegationProof = { verdict, note }` off a run. */
function delegationProofFromRun(run: HomeRun): DelegationProof | null {
	const proof = asRecord(asRecord(run.metadata)?.delegationProof);
	if (!proof || typeof proof.verdict !== "string" || !proof.verdict.trim()) {
		return null;
	}
	return {
		verdict: proof.verdict.trim(),
		note:
			typeof proof.note === "string" && proof.note.trim()
				? proof.note.trim()
				: null,
	};
}

const PROOF_VERDICT_VARIANTS: Record<string, BadgeVariant> = {
	verified: "success",
	proven: "success",
	passed: "success",
	unverified: "warning",
	partial: "warning",
	inconclusive: "warning",
	failed: "error",
	refuted: "error",
	rejected: "error",
};

function DelegationProofChip({ proof }: { proof: DelegationProof }) {
	const verdict = sanitizeUntrustedText(proof.verdict);
	const note = proof.note ? sanitizeUntrustedText(proof.note) : null;
	return (
		<Badge
			data-slot="delegation-proof"
			data-verdict={verdict.toLowerCase()}
			title={note ?? undefined}
			variant={PROOF_VERDICT_VARIANTS[verdict.toLowerCase()] ?? "secondary"}
		>
			Proof: {sentenceCase(verdict)}
		</Badge>
	);
}

/**
 * Projects a run-set row into delegation-card state; null when the run
 * delegated nothing. `delegatedTediId`/`childRunId` also arrive on the
 * parent-stream `message.completed`/terminal payloads — the run set is the
 * durable join.
 */
function delegationFromRun(run: HomeRun): DelegationWork | null {
	const childRunId = run.childRunId ?? null;
	const delegatedTediId = run.delegatedTediId ?? null;
	if (!childRunId && !delegatedTediId) return null;
	const metadata = asRecord(run.metadata);
	const childStatus = metadata?.childRunStatus;
	const status =
		!TERMINAL_RUN_STATUSES.has(run.status) &&
		(childStatus === "failed" ||
			childStatus === "completed" ||
			childStatus === "canceled")
			? childStatus
			: run.status;
	const envelope = asRecord(metadata?.delegationFailure);
	const failure =
		status === "failed"
			? {
					reason: asString(envelope?.reason) ?? null,
					error:
						asString(envelope?.error) ??
						asString(metadata?.childRunPreview) ??
						run.progress?.detail ??
						null,
				}
			: null;
	return {
		runId: run.id,
		childRunId,
		delegatedTediId,
		status,
		activityLabel: failure
			? plainFailure(failure)
			: plainRuntimeLabel(run.progress?.label ?? run.progress?.detail),
		failure,
		outcome: delegationOutcomeFromMetadata(status, metadata),
		proof: delegationProofFromRun(run),
		timing: {
			progress: run.progress,
			createdAt: run.createdAt,
			startedAt: run.startedAt,
			completedAt: run.completedAt,
			updatedAt: run.updatedAt,
			usage: run.usage,
			settledCharge: run.settledCharge,
		},
	};
}

const TERMINAL_RUN_STATUSES: ReadonlySet<TediRunStatus> =
	new Set<TediRunStatus>(["completed", "failed", "canceled"]);

/**
 * A blocked child (`childRunStopReason: "blocked"` / `childRunBlocker`) needs
 * the person; a child that stopped before producing anything was blocked by
 * its own limits. Everything else keeps the status verb.
 */
function delegationOutcomeFromMetadata(
	status: TediRunStatus,
	metadata: Record<string, unknown> | null,
): "needs_you" | "blocked" | null {
	if (!metadata || (status !== "failed" && status !== "completed")) return null;
	if (
		metadata.childRunStopReason === "blocked" ||
		asRecord(metadata.childRunBlocker)
	)
		return "needs_you";
	if (
		status === "failed" &&
		typeof metadata.childRunStopReason === "string" &&
		typeof metadata.childRunPreview === "string" &&
		/^No output was produced\b/.test(metadata.childRunPreview)
	)
		return "blocked";
	return null;
}

/**
 * Deduplicates delegation cards by delegated work identity
 * (`childRunId ?? runId`): N run-set rows carrying the same child run must
 * render ONE card. A terminal row beats an active one; among equals the
 * newest `createdAt` wins, so the card always shows the latest status.
 */
export function dedupeDelegations(runs: readonly HomeRun[]): DelegationWork[] {
	const byKey = new Map<
		string,
		{ work: DelegationWork; createdAt: number; terminal: boolean }
	>();
	for (const run of runs) {
		const work = delegationFromRun(run);
		if (!work) continue;
		const key = work.childRunId ?? work.runId;
		const terminal = TERMINAL_RUN_STATUSES.has(work.status);
		const createdAt = Date.parse(run.createdAt) || 0;
		const existing = byKey.get(key);
		const wins =
			!existing ||
			(terminal && !existing.terminal) ||
			(terminal === existing.terminal && createdAt >= existing.createdAt);
		if (wins) byKey.set(key, { work, createdAt, terminal });
	}
	return [...byKey.values()].map((entry) => entry.work);
}

/** The inline activity list shows only this many of the newest steps. */
const DELEGATION_ACTIVITY_LIMIT = 12;

export function DelegationWorkCard({
	work,
	tediName,
	LinkComponent,
	live,
	onStop,
	onRetry,
	pending = false,
}: {
	work: DelegationWork;
	/** Display name for the delegated tedi; never present an opaque id as a name. */
	tediName?: string | null;
	LinkComponent?: ComponentType<CardRunLinkProps>;
	/** Live progress, timing and child activity; absent renders the plain row. */
	live?: DelegationLiveState | null;
	/** Cancels the delegation (the parent Home run). */
	onStop?: () => void;
	/** Cancels a stalled delegation and starts it again. */
	onRetry?: () => void;
	/** A stop/retry is in flight: both controls stay busy until it lands. */
	pending?: boolean;
}) {
	const active = work.status === "queued" || work.status === "running";
	const who = sanitizeUntrustedText(tediName ?? "").trim() || "a tedi";
	const stalled = live?.phase === "stalled";
	const step = work.failure
		? plainFailure({ ...work.failure, who })
		: live
			? live.currentStep
			: work.activityLabel;
	// The runtime's own words stay one hover away.
	const stepTitle = work.failure?.error ?? step;
	const meta = live
		? [
				live.phase === "queued"
					? "Waiting to start"
					: live.elapsedMs != null
						? `${active ? "Running" : "Took"} ${formatDurationMs(Math.floor(live.elapsedMs / 1_000) * 1_000)}`
						: null,
				live.idleMs != null &&
				!stalled &&
				live.idleMs >= DELEGATION_IDLE_NOTICE_AFTER_MS
					? `last activity ${shortAge(live.idleMs)} ago`
					: null,
			].filter(Boolean)
		: [];
	return (
		<li
			data-slot="delegation-work-card"
			data-run-status={work.status}
			data-phase={live?.phase}
			className="flex w-full justify-start"
		>
			<div className="flex min-w-0 max-w-full flex-1 flex-col gap-1 rounded-xl px-1.5 py-1 text-kumo-subtle">
				<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
					{/* Decorative — see the note in `ToolCallCard`. */}
					<span
						aria-hidden="true"
						className="flex size-5 shrink-0 items-center justify-center"
					>
						{stalled ? (
							<Warning size={15} className="text-kumo-warning" />
						) : active ? (
							<Loader aria-label={`${who} is working`} size={15} />
						) : (
							<TreeStructure size={15} />
						)}
					</span>
					<Text as="span" truncate className="flex-1">
						<Text as="strong" weight="medium">
							{who}
						</Text>
						{active && !stalled ? " is working on this" : ""}
					</Text>
					{stalled ? (
						<Badge variant="warning" data-status="stalled">
							May be stuck
						</Badge>
					) : !live || live.phase === "waiting" ? (
						// A live card says "Running" in its timing line; the chip
						// stays for states that line does not name.
						<RunStatusChip status={work.status} />
					) : null}
					{work.proof ? <DelegationProofChip proof={work.proof} /> : null}
					<ExecutionLinkChip
						runId={work.runId}
						branch={work.childRunId ?? undefined}
						label="Details"
						LinkComponent={LinkComponent}
					/>
				</span>
				{step && !stalled ? (
					<Text
						as="span"
						role="label"
						tone="secondary"
						truncate
						className="pl-7"
						data-slot="delegation-step"
						title={sanitizeUntrustedText(stepTitle ?? step)}
					>
						{sanitizeUntrustedText(step)}
					</Text>
				) : null}
				{meta.length ? (
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="pl-7 tabular-nums"
						data-slot="delegation-timing"
					>
						{meta.join(" · ")}
					</Text>
				) : null}
				{stalled && live?.idleMs != null ? (
					<span
						role="status"
						data-slot="delegation-stalled"
						className="flex min-w-0 flex-col items-start gap-2 pl-7"
					>
						<Text as="span" role="label" tone="warning">
							No activity for {shortAge(live.idleMs)}. It may be stuck.
						</Text>
						<span
							className="flex items-center gap-2"
							aria-busy={pending || undefined}
						>
							{onStop ? (
								<Button
									size="sm"
									variant="outline"
									icon={<StopCircle size={14} />}
									disabled={pending}
									onClick={() => onStop()}
								>
									Stop
								</Button>
							) : null}
							{onRetry ? (
								<Button
									size="sm"
									variant="outline"
									icon={<ArrowCounterClockwise size={14} />}
									disabled={pending}
									onClick={() => onRetry()}
								>
									Stop and retry
								</Button>
							) : null}
						</span>
					</span>
				) : null}
				{live?.steps.length ? (
					<DelegationActivityList steps={live.steps} />
				) : null}
			</div>
		</li>
	);
}

const STEP_ICONS: Record<DelegationStep["status"], ReactNode> = {
	running: <Loader size={12} aria-hidden />,
	completed: <Check size={12} aria-hidden className="text-kumo-success" />,
	failed: <X size={12} aria-hidden className="text-kumo-danger" />,
};

/** The child run's steps, newest last, behind one quiet disclosure. */
function DelegationActivityList({
	steps,
	defaultOpen = false,
}: {
	steps: readonly DelegationStep[];
	defaultOpen?: boolean;
}) {
	const [open, setOpen] = useState(defaultOpen);
	const failed = steps.filter((step) => step.status === "failed").length;
	// Long runs keep only the newest steps on screen; the drawer has them all.
	const shown = steps.slice(-DELEGATION_ACTIVITY_LIMIT);
	return (
		<Collapsible open={open} onOpenChange={setOpen} className="pl-7">
			<CollapsibleTrigger
				data-slot="delegation-activity-toggle"
				flush
				className="min-h-6"
			>
				<Text as="span" role="caption" tone="secondary">
					{steps.length} step{steps.length === 1 ? "" : "s"}
					{failed ? ` · ${failed} failed` : ""}
				</Text>
				<CaretRight
					size={11}
					aria-hidden
					className={cn("transition-transform", open && "rotate-90")}
				/>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<ol
					data-slot="delegation-activity"
					aria-label="Steps"
					className="m-0 mt-1 grid list-none gap-0.5 border-kumo-hairline border-l p-0 pl-3"
				>
					{steps.length > shown.length ? (
						<Text as="li" role="caption" tone="secondary">
							{steps.length - shown.length} earlier steps in Details
						</Text>
					) : null}
					{shown.map((step) => (
						<li
							key={step.id}
							data-step-status={step.status}
							data-attempts={step.attempts > 1 ? step.attempts : undefined}
							className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2"
						>
							<span className="flex size-4 shrink-0 items-center justify-center">
								{STEP_ICONS[step.status]}
							</span>
							<Text
								as="span"
								role="caption"
								truncate
								title={step.detail ?? undefined}
							>
								{step.label}
								{step.retries
									? ` after ${step.retries} ${step.retries === 1 ? "retry" : "retries"}`
									: step.attempts > 1
										? ` ×${step.attempts}`
										: ""}
							</Text>
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="shrink-0 tabular-nums"
							>
								{step.status === "running"
									? "Running"
									: step.status === "failed"
										? "Failed"
										: (formatDurationMs(step.durationMs) ?? "Done")}
							</Text>
							{step.status === "failed" && step.failureReason ? (
								<Text
									as="span"
									role="caption"
									tone="secondary"
									truncate
									className="col-start-2 col-end-4"
									title={sanitizeUntrustedText(step.failureReason)}
								>
									{sanitizeUntrustedText(step.failureReason)}
								</Text>
							) : null}
						</li>
					))}
				</ol>
			</CollapsibleContent>
		</Collapsible>
	);
}

/**
 * A finished delegation, folded to one line under its answer: who did it, how
 * it ended, how long it took and what it cost when that is recorded.
 */
export function DelegationSummaryRow({
	work,
	tediName,
	LinkComponent,
}: {
	work: DelegationWork;
	tediName?: string | null;
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	const who = sanitizeUntrustedText(tediName ?? "").trim() || "A tedi";
	const timing = work.timing;
	const duration = timing
		? formatDurationBetween(
				timing.startedAt ?? timing.createdAt,
				timing.completedAt ?? timing.updatedAt,
			)
		: null;
	const verb =
		work.outcome === "needs_you"
			? "needs you"
			: work.outcome === "blocked"
				? "was blocked"
				: work.status === "completed"
					? "finished"
					: work.status === "failed"
						? "stopped with an error"
						: work.status === "canceled"
							? "was stopped"
							: sentenceCase(work.status).toLowerCase();
	// Only the delegated run's own settled charge is its cost; the parent run's
	// `usage.costUsd` is the kernel's routing call and would misstate it.
	// Shown as a share of this month's credits, never a count; omitted when
	// the viewer cannot read billing.
	const share = useCreditShare(timing?.settledCharge?.credits);
	const parts = [
		`${who} ${verb}${duration ? ` in ${duration}` : ""}`,
		share ? `${share.label} of this month's credits` : null,
	].filter(Boolean);
	return (
		<li
			data-slot="delegation-summary"
			data-run-status={work.status}
			className="flex w-full min-w-0 items-center gap-2 px-1.5 text-kumo-subtle"
		>
			<span
				aria-hidden="true"
				className="flex size-5 shrink-0 items-center justify-center"
			>
				{work.status === "completed" ? (
					<Check size={14} className="text-kumo-success" />
				) : work.status === "failed" ? (
					<X size={14} className="text-kumo-danger" />
				) : (
					<TreeStructure size={14} />
				)}
			</span>
			<Text
				as="span"
				role="label"
				tone="secondary"
				className="min-w-0 flex-1 tabular-nums [overflow-wrap:anywhere]"
			>
				{parts.join(" · ")}
			</Text>
			{work.proof ? <DelegationProofChip proof={work.proof} /> : null}
			<ExecutionLinkChip
				runId={work.runId}
				branch={work.childRunId ?? undefined}
				label="Details"
				appearance="inline"
				LinkComponent={LinkComponent}
			/>
		</li>
	);
}

// ---------------------------------------------------------------------------
// <ApprovalCard/>
// ---------------------------------------------------------------------------

export type ApprovalCardData = {
	/** approvalRequestId — the identity handed back to onResolve. */
	approvalId: string;
	/** The PARENT Home run to respond on (`kernelRuntime.respondApproval`). */
	runId: string;
	summary: string;
	/** operatorQuestion / args preview — the secondary explanatory line. */
	detail?: string | null;
	/** Tool arguments stay behind the details disclosure. */
	detailDisclosure?: boolean;
	/** The proposed call's full arguments, shown as formatted JSON. */
	args?: unknown;
	/** The proposed tool and app, shown quietly under the details. */
	toolName?: string | null;
	appSlug?: string | null;
	/** The proposed write's classified risk ("low", "medium", "high"). */
	riskTier?: string | null;
	/** The raw policy code behind `detail`, shown only in a tooltip. */
	reasonCode?: string | null;
	tediName?: string | null;
	/** The tedi the request acts for or delegates to, when known. */
	tediId?: string | null;
	/** First words of the operator's delegated request (untrusted text). */
	requestPreview?: string | null;
	status: "pending" | "escalated";
	/** Defaults to "approve_or_reject"; "no_action" renders without buttons. */
	decisionMode?: "approve_or_reject" | "no_action";
	/** Replaces the generic "no_action" explanation when a card knows why. */
	noActionNote?: string;
	/** Expired approvals are denied by default and render without buttons. */
	expired?: boolean;
	requestedAt?: string | null;
	/** End of the review window; the request expires unanswered after it. */
	expiresAt?: string | null;
	/** In-memory-only CLI-compatible scope for "always allow this session". */
	sessionScopeKey?: string;
	/**
	 * A decision on this delegation is being recorded, or was recorded by a
	 * resolver that was cut off. Absent means Approve and Reject both work.
	 */
	resolution?: Exclude<DelegationResolutionAction, { kind: "decide" }>;
};

/** The person's one available action while a decision is pending or unfinished. */
export function resolutionNote(
	resolution: NonNullable<ApprovalCardData["resolution"]>,
): string {
	return resolution.kind === "recording"
		? "Being recorded… A decision on this request is being saved. Check again in a moment."
		: `Your earlier ${resolution.decision === "approve" ? "approval" : "rejection"} was recorded but did not finish. ${resolution.decision === "approve" ? "Approve" : "Reject"} again to finish it.`;
}

export function hasOsApprovalAuthority(
	authority: { permissions: readonly string[] } | undefined,
): boolean {
	return (
		authority?.permissions.some(
			(permission) =>
				permission === "os:approve" || permission === "settings:manage",
		) ?? false
	);
}

export function approvalsForAuthority(
	cards: readonly ApprovalCardData[],
	authority:
		| { role?: string | null; permissions: readonly string[] }
		| undefined,
): ApprovalCardData[] {
	return cards.map((card) => {
		if (card.decisionMode === "no_action" || card.expired) return card;
		const delegation = isHomeDelegationApprovalId(card.approvalId);
		const canDecide = delegation
			? authority?.permissions.includes("tedis:update") &&
				(authority.role === "owner" || authority.role === "admin")
			: hasOsApprovalAuthority(authority);
		return canDecide
			? card
			: {
					...card,
					decisionMode: "no_action",
					sessionScopeKey: undefined,
					noActionNote: delegation
						? "An organization owner or admin must decide this delegation. Your account cannot approve or reject it."
						: "Your account cannot decide this approval. Ask an authorized operator to review it.",
				};
	});
}

// Match the reason stored on existing delegation proposals.
const WORKSTATION_NOT_STARTED_REASON =
	"embodied work for an isolate with a cold workstation";

/** Explain why a delegation needs approval. */
function delegationHoldReason(code: string, tediName: string): string {
	const copy = OS_COPY.approvalCard;
	const reserved = /^human-reserved:\s*(.+)$/.exec(code);
	if (reserved) {
		const actions = [
			...new Set(
				reserved[1]!
					.split(",")
					.map((id) => copy.reservedActions[id.trim()])
					.filter((action): action is string => Boolean(action)),
			),
		];
		return actions.length
			? copy.reservedReason(actions.join(" or "))
			: copy.policyReason;
	}
	if (code.startsWith("human correction requires approval"))
		return copy.askedForApproval;
	if (code === "operator explicitly held dispatch for approval")
		return copy.heldByOperator;
	const risk =
		/^(low|medium|high|critical|unknown) risk requires human approval$/.exec(
			code,
		);
	if (risk) return copy.riskReason(risk[1]!);
	if (/\bentrustment\b/.test(code)) return copy.notTrusted(tediName);
	const holds = copy.holds;
	const denied = /^dispatch denied by (session|tedi|org) policy/.exec(code);
	if (denied?.[1] === "org") return holds.orgPolicyDeny;
	if (denied?.[1] === "tedi") return holds.tediPolicyDeny(tediName);
	if (denied?.[1] === "session") return holds.sessionPolicyDeny;
	if (code.startsWith(WORKSTATION_NOT_STARTED_REASON))
		return holds.workstationCold(tediName);
	if (code.startsWith("workstation warming"))
		return holds.workstationWarming(tediName);
	if (code === "target not active") return holds.targetInactive(tediName);
	if (code === "target requires approval for its actions")
		return holds.targetAsksFirst(tediName);
	if (code === "target has no authorized scope groups")
		return holds.noGrants(tediName);
	if (code === "speaker lacks approval authority")
		return holds.speakerNoAuthority;
	if (code === "route classified as high risk") return holds.highRisk;
	if (
		code.startsWith("capability gap") ||
		code.includes("without body/workstation capability")
	)
		return holds.noWorkstation(tediName);
	if (code.startsWith("capacity:")) return holds.atCapacity(tediName);
	return copy.policyReason;
}

/**
 * Pending delegation approvals for a conversation, joined from
 * `runSet.approvalMirrors` (absent under `summary: true` — fetch the full run
 * set when rendering approvals). The respond target is the parent
 * `requires_approval` run matched by `childRunId`.
 */
export function approvalsFromRunSet(
	runSet: Pick<HomeRunSet, "runs" | "approvalMirrors">,
	tediNames: Record<string, string> = {},
	nowMs: number = Date.now(),
): ApprovalCardData[] {
	const mirrored = Object.values(runSet.approvalMirrors ?? {}).map((mirror) => {
		const parentRun = runSet.runs.find(
			(run) => run.childRunId === mirror.childRunId,
		);
		const tediName = mirror.delegatedTediId
			? (tediNames[mirror.delegatedTediId] ?? null)
			: null;
		return {
			approvalId: mirror.approvalRequestId,
			runId: parentRun?.id ?? mirror.childRunId,
			summary: "Delegated work is blocked on your approval",
			tediName,
			status: mirror.status,
			requestedAt: mirror.blockedAt,
		};
	});
	const recommendations = runSet.runs.flatMap((run): ApprovalCardData[] => {
		const metadata = asRecord(run.metadata);
		const delegation = asRecord(metadata?.homeDelegation);
		const decision = asRecord(delegation?.decision);
		if (!delegation || !decision) return [];
		if (decision.mode !== "needs_approval") return [];
		// A child or resolved proposal is no longer a recommendation. Terminal
		// drafts remain visible as history, without reopening their approval gate.
		if (run.childRunId) return [];
		const workOrder = asRecord(delegation.workOrder);
		const delegationStatus = (
			asString(delegation.resolutionStatus) ?? asString(workOrder?.status)
		)?.toLowerCase();
		if (
			delegationStatus &&
			delegationStatus !== "draft" &&
			delegationStatus !== "pending"
		) {
			return [];
		}
		const targetTediId = asString(workOrder?.targetTediId);
		const targetLabel = asString(workOrder?.targetTediLabel);
		const tediName =
			targetLabel ?? (targetTediId ? (tediNames[targetTediId] ?? null) : null);
		const reason = asString(decision.reason) ?? "";
		const reasonCode = reason.startsWith(WORKSTATION_NOT_STARTED_REASON)
			? null
			: reason || null;
		const request = OS_COPY.approvalCard.delegationRequest(
			tediName ?? "the selected worker",
		);
		const holdReason = [
			request,
			delegationHoldReason(reason, tediName ?? "This worker"),
		].join(" ");
		// The hold is placed when the run is created; later run updates (the
		// decision itself) must not move "asked".
		const requestedAt = run.createdAt;
		if (TERMINAL_RUN_STATUSES.has(run.status)) {
			const reconciliation = asRecord(metadata?.kernelReconciliation);
			const expiredReason =
				reconciliation?.action === "mark_expired"
					? asString(reconciliation.reason)
					: undefined;
			return [
				{
					approvalId: homeDelegationApprovalId(run.id),
					runId: run.id,
					summary: expiredReason
						? "Delegation approval expired"
						: `Delegation proposal from ${run.status} run`,
					detail: holdReason,
					reasonCode,
					tediName,
					tediId: targetTediId ?? null,
					status: "pending",
					decisionMode: "no_action",
					noActionNote: expiredReason
						? `Expired without a decision: ${expiredReason}. Nothing was dispatched.`
						: "This run has ended. The proposal is retained as history and cannot be approved or rejected.",
					requestedAt,
				},
			];
		}
		const expiresAt = asString(delegation.expiresAt) ?? null;
		const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
		const review = delegationAgentReviewState(
			asRecord(delegation.agentReview),
			tediNames,
			nowMs,
		);
		if (review?.state === "approved") return [];
		if (review?.state === "pending") {
			// The org's approval tedi is deciding: no operator buttons (and no
			// session auto-approval) until it declines or the review expires.
			return [
				{
					approvalId: homeDelegationApprovalId(run.id),
					runId: run.id,
					summary: `Awaiting ${review.approverName} decision`,
					detail: holdReason,
					reasonCode,
					tediName,
					status: "pending" as const,
					decisionMode: "no_action" as const,
					noActionNote: `${review.approverName} decides through the Work approval plane; you'll be asked only if it declines or the review expires.`,
					requestedAt,
				},
			];
		}
		const resolution = delegationResolutionAction(metadata, nowMs);
		return [
			{
				approvalId: homeDelegationApprovalId(run.id),
				runId: run.id,
				summary: tediName ? `${tediName} is ready to start` : "Ready to start",
				detail: review ? `${review.outcome}. ${holdReason}` : holdReason,
				reasonCode,
				tediName,
				tediId: targetTediId ?? null,
				requestPreview: delegationRequestPreview(workOrder),
				status: "pending" as const,
				requestedAt,
				expiresAt,
				...(Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs
					? { expired: true }
					: {}),
				// A pending or unfinished decision is never auto-approved.
				...(resolution.kind === "decide"
					? {
							sessionScopeKey: `delegate:${targetTediId ?? targetLabel ?? "?"}`,
						}
					: { resolution }),
			},
		];
	});
	// Parked Home tool writes: the run holds the approval id and the exact
	// proposed call, so the card can be answered in the thread.
	const writes = runSet.runs.flatMap((run): ApprovalCardData[] => {
		if (run.status !== "requires_approval") return [];
		const metadata = asRecord(run.metadata);
		const approvalId = asString(metadata?.approvalRequestId);
		const proposal = asRecord(metadata?.kernelWriteProposal);
		const toolName = asString(proposal?.toolName);
		if (!approvalId || !toolName) return [];
		const appSlug = asString(proposal?.appSlug);
		const args =
			proposal?.args === undefined ? null : JSON.stringify(proposal.args);
		return [
			{
				approvalId,
				runId: run.id,
				summary:
					asString(proposal?.summary) ??
					describeToolCall(toolName, asRecord(proposal?.args)),
				detailDisclosure: true,
				detail: args && args.length > 240 ? `${args.slice(0, 239)}…` : args,
				...(proposal?.args === undefined ? {} : { args: proposal.args }),
				toolName,
				appSlug,
				...(asString(proposal?.riskTier)
					? { riskTier: asString(proposal?.riskTier) }
					: {}),
				status: "pending",
				requestedAt: run.createdAt,
				sessionScopeKey: `write:${appSlug ?? "?"}:${toolName}`,
			},
		];
	});
	return [...mirrored, ...recommendations, ...writes];
}

/** The operator's request without context tokens, cut to one readable line. */
function delegationRequestPreview(
	workOrder: Record<string, unknown> | null,
): string | null {
	const request = (
		asString(workOrder?.sourceContent) ??
		asString(workOrder?.objective) ??
		""
	)
		.replace(/\[\[tedix-context:[^\]]*\]\]/g, " ")
		.replace(/^#+\s*/gm, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!request) return null;
	return request.length > 160 ? `${request.slice(0, 159).trimEnd()}…` : request;
}

/**
 * Project `homeDelegation.agentReview` (the org's approval tedi deciding a
 * held delegation) into card state. Expiry is derived here, never stored.
 */
function delegationAgentReviewState(
	review: Record<string, unknown> | null,
	tediNames: Record<string, string>,
	nowMs: number,
):
	| { state: "pending"; approverName: string }
	| { state: "approved"; approverName: string }
	| { state: "declined"; approverName: string; outcome: string }
	| null {
	if (!review) return null;
	const approverTediId = asString(review.approverTediId);
	const approverName =
		asString(review.approverTediLabel) ??
		(approverTediId ? tediNames[approverTediId] : undefined) ??
		"The approval tedi";
	const status = asString(review.status);
	if (status === "approved") return { state: "approved", approverName };
	if (status === "pending") {
		const expiresAtMs = Date.parse(asString(review.expiresAt) ?? "");
		if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs)
			return { state: "pending", approverName };
		return {
			state: "declined",
			approverName,
			outcome: `${approverName} did not decide before the review expired`,
		};
	}
	if (status === "rejected") {
		const rationale = asString(review.rationale) ?? asString(review.reason);
		return {
			state: "declined",
			approverName,
			outcome: rationale
				? `${approverName} declined: ${rationale}`
				: `${approverName} declined`,
		};
	}
	if (status === "unavailable") {
		const reason = asString(review.reason);
		return {
			state: "declined",
			approverName,
			outcome: reason
				? `${approverName} could not review: ${reason}`
				: `${approverName} could not review`,
		};
	}
	return null;
}

/**
 * Pending-approval card. Approve/Reject only dispatch the callback — the card
 * never flips its own state; the integrator resolves the outcome from
 * `approval.resolved` / run-set refresh and unmounts or re-renders the card.
 * `decision` maps 1:1 onto `kernelRuntime.respondApproval`'s `decision` enum.
 *
 * AUTHORITATIVE-ONLY, and never optimistic. Resolving an approval releases a
 * parked write proposal: the downstream tool call then actually runs. A card
 * that flipped to "approved" locally would claim an authorization the kernel
 * has not granted, and `tediApprovals.resolve` refuses a second attempt, so a
 * rollback could not undo it either. While the decision is in flight the card
 * stays exactly as it is, marked busy, and says what it is waiting for.
 */
export function ApprovalCard({
	approval,
	resolving = false,
	onResolve,
	onAlwaysApprove,
}: {
	approval: ApprovalCardData;
	resolving?: boolean;
	onResolve?: (
		approvalId: string,
		decision: "approve" | "reject",
		delegateRecommendation?: boolean,
	) => void;
	onAlwaysApprove?: (approvalId: string, scopeKey: string) => void;
}) {
	useOsFormattingPreferences();
	const expired = approval.expired === true;
	const decisionMode = approval.decisionMode ?? "approve_or_reject";
	const actionable = !expired && decisionMode === "approve_or_reject";
	const resolution = actionable ? approval.resolution : undefined;
	const isDelegation = isHomeDelegationApprovalId(approval.approvalId);
	// Only the clicked button shows progress; the rest are just disabled.
	const [clicked, setClicked] = useState<"approve" | "reject" | "delegate">();
	const inFlight = resolving ? clicked : undefined;
	const resolve = (choice: "approve" | "reject" | "delegate"): void => {
		setClicked(choice);
		onResolve?.(
			approval.approvalId,
			choice === "approve" ? "approve" : "reject",
			choice === "delegate" ? true : undefined,
		);
	};
	return (
		<li
			data-slot="approval-card"
			data-approval-status={expired ? "expired" : approval.status}
			data-pending={resolving || undefined}
			aria-busy={resolving || undefined}
			className="flex w-full justify-start"
		>
			<div
				className={cn(
					"grid w-full min-w-0 max-w-[860px] grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2.5 rounded-xl border px-3.5 py-2.5",
					expired
						? "border-kumo-hairline bg-kumo-base"
						: "border-kumo-warning bg-kumo-warning-tint",
				)}
			>
				<span className="mt-0.5 shrink-0 text-kumo-warning">
					<ShieldWarning size={18} aria-hidden />
				</span>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<Text
						as="strong"
						tone="strong"
						weight="medium"
						className="tracking-[-0.2px]"
					>
						{sanitizeUntrustedText(approval.summary)}
					</Text>
					{approval.requestPreview ? (
						<Text
							as="p"
							role="body"
							className="break-words"
							data-slot="approval-request"
						>
							“{sanitizeUntrustedText(approval.requestPreview)}”
						</Text>
					) : null}
					{actionable && !isDelegation ? (
						<ApprovalDecisionCopy
							approval={{
								actionType: "home_request",
								review: {
									intent: approval.toolName ? "home_write" : "home_request",
								},
								riskTier: approval.riskTier,
							}}
						/>
					) : null}
					<Text as="span" role="label" tone="secondary">
						{approval.tediName
							? sanitizeUntrustedText(approval.tediName)
							: "Tedix"}
						{approval.status === "escalated" ? " · escalated" : ""}
						{approval.requestedAt ? (
							<>
								{" · asked "}
								<time
									dateTime={approval.requestedAt}
									title={absoluteTime(approval.requestedAt)}
								>
									{relativeTime(approval.requestedAt)}
								</time>
							</>
						) : null}
						{actionable && approval.expiresAt ? (
							<>
								{" · expires "}
								<time
									dateTime={approval.expiresAt}
									title={absoluteTime(approval.expiresAt)}
								>
									{relativeTime(approval.expiresAt)}
								</time>
							</>
						) : null}
					</Text>
					{approval.args !== undefined ? (
						<JsonDetails
							label="Details"
							payload={{
								complete: true,
								value: approval.args,
								raw: approval.detail ?? "",
							}}
						/>
					) : null}
					{approval.detail && approval.args === undefined ? (
						approval.detailDisclosure ? (
							<Collapsible>
								<CollapsibleDefaultTrigger className="group/disclosure">
									Details
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent keepMounted>
									<pre className="whitespace-pre-wrap break-words text-sm">
										{sanitizeUntrustedText(approval.detail)}
									</pre>
								</CollapsibleDefaultContent>
							</Collapsible>
						) : (
							<Text as="p" role="body" className="break-words">
								{sanitizeUntrustedText(approval.detail)}
								{approval.reasonCode ? (
									<Tooltip>
										<TooltipTrigger
											render={
												<Button
													type="button"
													variant="ghost"
													size="icon-sm"
													aria-label={OS_COPY.approvalCard.policyDetails}
													data-slot="approval-reason-code"
													className="ml-1 inline-flex items-center justify-center align-[-2px] text-kumo-subtle hover:text-kumo-default"
												/>
											}
										>
											<Info size={14} aria-hidden />
										</TooltipTrigger>
										<TooltipContent>
											{OS_COPY.approvalCard.policyDetails}:{" "}
											{sanitizeUntrustedText(approval.reasonCode)}
										</TooltipContent>
									</Tooltip>
								) : null}
							</Text>
						)
					) : null}
					{expired ? (
						<Text as="span" role="label" tone="error">
							Expired — denied by default per safety policy.
						</Text>
					) : null}
					{!expired && decisionMode === "no_action" ? (
						<Text as="span" role="label" tone="secondary">
							{approval.noActionNote
								? sanitizeUntrustedText(approval.noActionNote)
								: "This request resolves through its own surface; no approve/deny decision applies here."}
						</Text>
					) : null}
					{resolution ? (
						<Text
							as="span"
							role="label"
							tone="secondary"
							data-slot="approval-resolution"
						>
							{resolutionNote(resolution)}
						</Text>
					) : null}
					{resolving ? (
						<span
							className="text-kumo-subtle text-xs"
							role="status"
							data-slot="approval-pending"
						>
							Waiting for Tedix to confirm your decision…
						</span>
					) : null}
				</div>
				{resolution?.kind === "finish" ? (
					<span className="col-span-2 flex min-w-0 flex-wrap items-center justify-start gap-2 pl-[30px]">
						<Button
							size="sm"
							icon={
								resolution.decision === "approve" ? (
									<Check size={14} />
								) : (
									<X size={14} />
								)
							}
							loading={inFlight === resolution.decision}
							disabled={resolving}
							onClick={() => resolve(resolution.decision)}
						>
							{resolution.decision === "approve"
								? "Finish approval"
								: "Finish rejection"}
						</Button>
					</span>
				) : actionable && !resolution ? (
					<span className="col-span-2 flex min-w-0 flex-wrap items-center justify-start gap-2 pl-[30px]">
						<Button
							size="sm"
							icon={<Check size={14} />}
							loading={inFlight === "approve"}
							disabled={resolving}
							onClick={() => resolve("approve")}
						>
							Approve
						</Button>
						<Button
							size="sm"
							variant="outline"
							icon={<X size={14} />}
							loading={inFlight === "reject"}
							disabled={resolving}
							onClick={() => resolve("reject")}
						>
							Reject
						</Button>
						<Button
							size="sm"
							variant="ghost"
							loading={inFlight === "delegate"}
							disabled={resolving}
							onClick={() => resolve("delegate")}
						>
							Decide for me
						</Button>
						{approval.sessionScopeKey ? (
							<Button
								size="sm"
								variant="ghost"
								disabled={resolving}
								onClick={() =>
									onAlwaysApprove?.(
										approval.approvalId,
										approval.sessionScopeKey as string,
									)
								}
							>
								Always allow this session
							</Button>
						) : null}
					</span>
				) : null}
			</div>
		</li>
	);
}

// ---------------------------------------------------------------------------
// <WorkflowOfferCard/>
// ---------------------------------------------------------------------------

/**
 * The workflow Home offered in its latest reply. The offer stands only while
 * that reply is the newest run in the conversation; any later turn retires it.
 */
export function offeredWorkflowFromRuns(
	runs: readonly HomeRun[],
): { runId: string; slug: string } | null {
	const latest = [...runs].sort(
		(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
	)[0];
	if (!latest || latest.status !== "completed") return null;
	const route = asRecord(asRecord(latest.metadata)?.kernelRoute);
	const slug = asString(route?.workflowHint)?.trim();
	return route?.routeKind === "run_workflow" && slug
		? { runId: latest.id, slug }
		: null;
}

/** Start button for a workflow Home offered; typed replies never start it. */
export function WorkflowOfferCard({
	slug,
	canStart,
	starting = false,
	onStart,
}: {
	slug: string;
	canStart: boolean;
	starting?: boolean;
	onStart: () => void;
}) {
	return (
		<li data-slot="workflow-offer-card" className="flex w-full justify-start">
			<Surface
				tier="panel"
				className="flex w-full min-w-0 max-w-[860px] flex-wrap items-center gap-3 px-3.5 py-2.5"
			>
				<Text as="span" className="min-w-0 flex-1 break-words">
					Start the {sanitizeUntrustedText(slug)} workflow
				</Text>
				{canStart ? (
					<Button
						size="sm"
						icon={<Play size={14} />}
						loading={starting}
						disabled={starting}
						onClick={onStart}
					>
						Start
					</Button>
				) : (
					<Text as="span" role="label" tone="secondary">
						Your account cannot start workflows.
					</Text>
				)}
			</Surface>
		</li>
	);
}

// ---------------------------------------------------------------------------
// <RunControls/>
// ---------------------------------------------------------------------------

/** Statuses `cancelRun` can interrupt — the run set's active set. */
const STOPPABLE_RUN_STATUSES: ReadonlySet<TediRunStatus> =
	new Set<TediRunStatus>(["queued", "running", "requires_approval"]);

/** True while the composer's send slot shows Stop for this run. */
export function isStoppableRunStatus(status: TediRunStatus): boolean {
	return STOPPABLE_RUN_STATUSES.has(status);
}

/**
 * Retry for one failed run; Stop lives in the composer's send slot. Pure and
 * NEVER optimistic: Retry only dispatches; the integrator keeps `status`
 * sourced from the run set / stream terminals (`run.failed`, `run.started` of
 * the retry) and passes `pending` from the mutation. Retry supports failed
 * delegated runs and model failures before routing. The API rechecks
 * eligibility. Renders null when no control applies.
 */
export function RunControls({
	status,
	delegated = false,
	routeRetryable = false,
	pending = false,
	onRetry,
}: {
	status: TediRunStatus;
	/** True when the run has a `delegatedTediId` (retry eligibility). */
	delegated?: boolean;
	/** A model failure before any route or side effect was selected. */
	routeRetryable?: boolean;
	/** True while a cancel/retry mutation is in flight. */
	pending?: boolean;
	onRetry?: () => void;
}) {
	if (status !== "failed" || !(delegated || routeRetryable)) return null;
	return (
		<div
			data-slot="run-controls"
			data-run-status={status}
			data-pending={pending || undefined}
			// Retry opens a new execution epoch that spends, so it may not render
			// its effect before the server confirms: the only in-flight signal is
			// a busy control.
			aria-busy={pending || undefined}
			className="flex items-center gap-2"
		>
			<Button
				size="sm"
				variant="outline"
				icon={<ArrowCounterClockwise size={14} />}
				disabled={pending}
				onClick={() => onRetry?.()}
			>
				Retry
			</Button>
		</div>
	);
}
