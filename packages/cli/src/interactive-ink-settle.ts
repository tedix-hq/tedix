import { StatusSpinner } from "./activity";
import type { CommandContext } from "./command-types";
import { formatSendResult } from "./commands-run-result";
import { errorText } from "./format-trace-inspect";
import type { TedixHomeClient } from "./home-client";
import { type HomeRunSummary, isSettledHomeStatus } from "./home-payload";
import { isPendingHomeApproval } from "./home-run-approval";
import { InFlightRegistry } from "./inflight";
import type { InkReplBridge } from "./ink-bridge";
import type { LiveActivityPanel } from "./live-panel";
import { isActivityNoise } from "./live-panel-activity";
import type { CliOptions } from "./shared";
import { muted } from "./theme";
import type { ColorMode } from "./terminal";
import { waitForSettlement } from "./turn-settlement";

export function askHumanQuestion(summary: HomeRunSummary): string | null {
	if (summary.kernelRoute?.routeKind !== "ask_human") return null;
	const question = summary.kernelRoute.clarifyingQuestion;
	if (typeof question === "string" && question.trim()) return question.trim();
	return summary.assistantText?.trim() || null;
}

/**
 * Decide what to commit as a settled turn's answer body (answer attribution).
 *
 * The captured `reportSendResult` output can be pure server noise (the
 * "no runtime events" progress placeholder) when a run settles without
 * `assistantText` — never commit that as the answer. Noise lines are stripped;
 * when nothing meaningful remains the turn is empty.
 *
 * Pure — exported for tests.
 */
export function resolveAnswerCommit(opts: { captured: string[] }): {
	source: "captured" | "empty";
	lines: string[];
} {
	const withoutNoise = opts.captured.filter((l) => !isActivityNoise(l));
	if (withoutNoise.some((l) => l.trim().length > 0)) {
		return { source: "captured", lines: withoutNoise };
	}
	return { source: "empty", lines: [] };
}

/** Commit fast and polled answers with the same attribution and replay policy. */
export function commitInkSendResult(
	summary: HomeRunSummary,
	context: Pick<CommandContext, "json" | "color" | "poll">,
	bridge: Pick<
		InkReplBridge,
		"markMessageSeen" | "markRunSeen" | "commitLines"
	>,
	onTediLabel?: (homeRunId: string, label: string) => void,
): void {
	const result = formatSendResult(summary, context);
	const resolved = resolveAnswerCommit({
		captured: [...result.stdout, ...result.stderr],
	});
	const label = summary.targetTediLabel?.trim();
	if (summary.status === "completed" && summary.delegatedTediId && label) {
		onTediLabel?.(summary.homeRunId, label);
	}
	const answerIsChildResult = Boolean(
		summary.status === "completed" &&
		summary.delegatedTediId &&
		summary.childRunPreview &&
		summary.assistantText === summary.childRunPreview,
	);
	bridge.markMessageSeen(`${summary.homeRunId}:assistant`);
	// A delegated acknowledgement must leave its later worker answer visible.
	if (
		summary.status !== "completed" ||
		answerIsChildResult ||
		!summary.delegatedTediId
	) {
		bridge.markRunSeen(summary.homeRunId);
	}
	bridge.commitLines(
		answerIsChildResult && label ? label : "kernel",
		resolved.source === "captured"
			? resolved.lines
			: [muted("(No reply — the run finished without text.)", context.color)],
	);
}

/**
 * HARD CEILING for a turn the CLI lost track of — waitForSettlement gave up
 * (pollTimeoutMs expired with the run still unsettled) or threw. Never leaves
 * the spinner running: commits a clear handoff or error line. The caller owns registry/panel
 * cleanup and clearDispatchInflight.
 *
 * Exported for tests.
 */
export function commitLostRunOutcome(opts: {
	bridge: InkReplBridge;
	homeRunId: string;
	error?: unknown;
}): void {
	const { bridge, homeRunId, error } = opts;
	bridge.commitLines(
		error !== undefined ? "error" : "handoff",
		error !== undefined
			? [
					`Error: ${errorText(error)}`,
					`Press ↑ to edit and resend, or inspect \`tedix tail ${homeRunId}\` if the run may still be active.`,
				]
			: [
					`Run ${homeRunId} is continuing in the background. I'll show its answer here when it arrives. You can also check \`tedix runs\` or \`tedix tail ${homeRunId}\`.`,
				],
	);
}

/**
 * Background settler for the ink REPL path.
 *
 * Same logic as backgroundSettle but routes output through the InkReplBridge
 * instead of printAbovePrompt/readline, so settled results commit to the
 * Static transcript rather than being cursor-written above the prompt.
 *
 * Termination guarantee: EVERY exit — settled, timeout-unsettled, thrown —
 * commits a terminal transcript item and clears the dispatch
 * in-flight flag, so the thinking spinner can never outlive the turn.
 *
 * Exported for tests.
 */
export async function backgroundSettleInk(opts: {
	client: TedixHomeClient;
	homeRunId: string;
	initialSummary: HomeRunSummary;
	options: CliOptions;
	color: ColorMode;
	registry: InFlightRegistry;
	panel: LiveActivityPanel;
	bridge: InkReplBridge;
	signal: AbortSignal;
	/**
	 * Reports the delegated tedi's label once the settled summary carries it,
	 * so the REPL can attribute the run's later async-completion message
	 * (surfaced by the conversation poller) to the tedi instead of "kernel".
	 */
	onTediLabel?: (homeRunId: string, label: string) => void;
	/**
	 * Present an approval discovered by the authoritative settlement read.
	 * The initial ask response can precede the kernel's delegation verdict, so
	 * the Ink path must open the same modal after background polling instead of
	 * committing fallback slash-command prose to the transcript.
	 */
	onPendingApproval?: (summary: HomeRunSummary) => Promise<void> | void;
	/** Present an ask_human route as an input-owning modal. */
	onPendingQuestion?: (summary: HomeRunSummary) => Promise<void> | void;
}): Promise<void> {
	const {
		client,
		homeRunId,
		initialSummary,
		options,
		color,
		registry,
		panel,
		bridge,
		signal,
	} = opts;

	try {
		const quietSpinner = new StatusSpinner({
			animate: false,
			quiet: true,
			onLog: (row) => panel.recordActivity(homeRunId, row),
			// Streamed answer text belongs to the DYNAMIC panel only — it is never
			// committed to the Ink transcript, so the canonical answer that
			// commitInkSendResult writes below stays the only persisted copy.
			onStream: (tail) => panel.recordAnswerStream(homeRunId, tail),
		});
		const summary = await waitForSettlement(
			client,
			homeRunId,
			initialSummary,
			{ ...options, pollTimeoutMs: options.pollTimeoutMs },
			color,
			quietSpinner,
		);
		if (signal.aborted) return;
		const entry = registry.settle(homeRunId);
		// Double-settle guard: another path (the conversation poller surfacing the
		// server-settled answer, or a duplicate settler) already committed this
		// run's outcome — nothing more to show. finally{} still clears in-flight.
		if (!entry) return;

		panel.settle(homeRunId);
		// Tell the poller this run's ack/output message was already shown by the
		// dispatch path. Run-level suppression is applied further down ONLY when
		// the committed answer is the promoted child result — a delegated turn
		// that settled on its fast-ack must still let the poller surface the
		// later `:async-completion:assistant` message (the tedi's actual answer).
		bridge.markMessageSeen(`${homeRunId}:assistant`);

		// The initial ask response commonly arrives before Home has persisted its
		// delegation verdict. If settlement reveals a parked approval, transfer
		// ownership from the old in-flight entry to the typed modal. Remove the
		// settled entry BEFORE invoking the callback: a session-scoped automatic
		// approval may immediately re-register this same Home run for its child
		// dispatch, and removing afterward would delete the new entry.
		if (isPendingHomeApproval(summary) && opts.onPendingApproval) {
			registry.remove(homeRunId);
			try {
				await opts.onPendingApproval(summary);
				return;
			} catch (error) {
				// Fail soft to the existing command-based approval receipt. The
				// server-side draft remains pending and exactly-once resolution is
				// still owned by respond_home_approval.
				bridge.commitLines("output", [
					`[tedix] Could not open the approval selector: ${errorText(error)}`,
				]);
			}
		}

		const question = askHumanQuestion(summary);
		if (question && opts.onPendingQuestion) {
			registry.remove(homeRunId);
			try {
				await opts.onPendingQuestion(summary);
			} catch (error) {
				bridge.commitLines("kernel", [question]);
				bridge.commitLines("error", [
					`[tedix] Could not open the question prompt: ${errorText(error)}`,
				]);
			}
			return;
		}

		// HARD CEILING: waitForSettlement RESOLVES (does not throw) when
		// pollTimeoutMs expires with the run still unsettled. Never fall through
		// to the answer-commit path with a non-answer.
		if (!isSettledHomeStatus(summary.status)) {
			commitLostRunOutcome({
				bridge,
				homeRunId,
			});
			registry.remove(homeRunId);
			return;
		}

		commitInkSendResult(
			summary,
			{ json: options.json, color, poll: options.poll },
			bridge,
			opts.onTediLabel,
		);
		registry.remove(homeRunId);
	} catch (error) {
		const entry = registry.settle(homeRunId);
		if (entry) {
			panel.settle(homeRunId);
			commitLostRunOutcome({
				bridge,
				homeRunId,
				error,
			});
			registry.remove(homeRunId);
		}
	} finally {
		bridge.clearDispatchInflight();
	}
}

/** Translate dispatch-policy internals into the operator decision being made. */
export function approvalReasonForDisplay(
	summary: HomeRunSummary,
	targetLabel: string,
): string | undefined {
	// The shadow-miss marker used to be prefixed onto `reason` and stripped here;
	// it is a structured field on the decision now, so there is nothing to undo.
	const raw = summary.delegationReason?.trim();
	if (!raw) return undefined;
	if (raw === "target not active") {
		return `${targetLabel} is in standby. Approval wakes it and dispatches this work order.`;
	}
	if (raw === "target requires approval for its actions") {
		return `${targetLabel}'s policy requires approval before this work order is dispatched.`;
	}
	if (raw === "operator explicitly held dispatch for approval") {
		return "You asked Home to hold this work order for an explicit decision.";
	}
	if (raw === "route classified as high risk") {
		return "Home classified this work order as high risk.";
	}
	return raw;
}

/**
 * Claim a terminal run for an explicit interactive `/run` read.
 *
 * The background settler and conversation poller may discover the same terminal
 * answer at the same time. The registry is the single ownership latch: the path
 * that settles it first renders the answer; the loser stays silent.
 */
export function claimTerminalRunForInteractiveRead(input: {
	bridge: InkReplBridge;
	homeRunId: string;
	panel: LiveActivityPanel;
	registry: InFlightRegistry;
	status?: string;
	wasTracked: boolean;
}): "print" | "suppress" {
	if (!input.wasTracked || !isSettledHomeStatus(input.status)) return "print";
	const entry = input.registry.settle(input.homeRunId);
	if (!entry) return "suppress";
	input.panel.settle(input.homeRunId);
	input.registry.remove(input.homeRunId);
	input.bridge.markMessageSeen(`${input.homeRunId}:assistant`);
	input.bridge.markRunSeen(input.homeRunId);
	return "print";
}
