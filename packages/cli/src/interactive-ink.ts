/**
 * ink-based interactive REPL (TTY): the Static-transcript chat surface, its
 * non-blocking background settler, approval flow, and session management.
 * Extracted verbatim from index.ts; screens and shared state live in the
 * interactive-ink-*.ts modules next to this file.
 */

import type { RenderOptions } from "ink";
import { INTERACTIVE_KEY_HINTS, renderBanner } from "./banner";
import type { CommandContext } from "./command-types";
import { interactiveSlashCommands } from "./commands";
import { parseHomeMessagesPayload } from "./conversation-poll-page";
import { ConversationPoller } from "./conversation-poller";
import type { TerminalOutput } from "./format";
import { errorText } from "./format-trace-inspect";
import { InFlightRegistry } from "./inflight";
import { InkReplBridge } from "./ink-bridge";
import { dispatchInkLine } from "./interactive-ink-dispatch";
import {
	inkThinkingLabel,
	shouldShowInkThinking,
} from "./interactive-ink-format";
import { type InkReplState, resolveInkApproval } from "./interactive-ink-state";
import { LiveActivityPanel } from "./live-panel";
import { renderMarkdown } from "./markdown";
import { isConnectionError } from "./operator/runtime-errors";
import { resolveCliSelectors } from "./organization-target";
import { CLI_VERSION, type CliOptions } from "./shared";
import { isTuiScreenReaderEnabled } from "./tui-accessibility";

/** Ink options shared with raw-terminal regression tests. */
export const INTERACTIVE_INK_RENDER_OPTIONS = {
	exitOnCtrlC: false,
	// Opt in to native terminal detection so Shift+Enter is distinguishable
	// from Enter where Kitty's keyboard protocol is supported.
	kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] },
	// Only rewrite lines whose rendered content changed. Spinner ticks otherwise
	// resend the bordered composer and decorations, magnifying missed cursor erase
	// into the stacked components seen in remote/local terminal surfaces.
	incrementalRendering: true,
} satisfies RenderOptions;

/**
 * Ordinary exit clears the draft first. Its empty placeholder is one row,
 * plus the two borders. Ink leaves this frame painted with the cursor below
 * it, so erase these rows before the parent shell prints its prompt.
 */
export function eraseInteractiveComposer(
	stream: Pick<NodeJS.WriteStream, "write">,
): void {
	stream.write(`${"\r\u001b[2K\u001b[1A".repeat(3)}\r\u001b[2K`);
}

/**
 * ink-based interactive REPL for TTY terminals.
 *
 * Uses ink's <Static> + dynamic <Box> model so committed transcript lines
 * go to native scrollback (write-once, never cursor-up'd) and only a small
 * dynamic area at the bottom re-renders. This replaces the readline + cursor-
 * manipulation approach for the TTY path only.
 */
export async function runInteractiveInk(
	ctx: CommandContext,
	conversationId: string,
	options?: CliOptions,
): Promise<void> {
	// Buffer keystrokes typed while ink loads and mounts — the dynamic imports
	// + first render take long enough that early characters were silently lost
	// (live finding: "hi! what can…" arrived as "what can…"). Captured raw here
	// and seeded as the composer's initial value below. Escape sequences and
	// control chars typed pre-mount are stripped (arrows/Enter can't meaningfully
	// replay into a not-yet-mounted composer).
	const earlyChunks: Buffer[] = [];
	const captureEarlyInput = (chunk: Buffer) => {
		earlyChunks.push(chunk);
	};
	if (process.stdin.isTTY) {
		try {
			process.stdin.setRawMode(true);
		} catch {
			// non-fatal: worst case early keystrokes are lost, as before
		}
		process.stdin.resume();
		process.stdin.on("data", captureEarlyInput);
	}

	// Lazily import ink so non-TTY/non-interactive paths never load React.
	const { render } = await import("ink");
	const { createElement } = await import("react");
	const { InkRepl } = await import("./ink-repl");

	const registry = new InFlightRegistry();
	const muxAbort = new AbortController();
	const { workspace: connectedWorkspace } = resolveCliSelectors(options);

	// Panel as a pure data source: runs the poll loop, accumulates RunState; the
	// ink layer renders it via getStates(). The panel itself never draws.
	const panel = new LiveActivityPanel({
		isTty: true,
		ops: ctx.client as unknown as import("./live-panel").PanelHomeOps,
	});

	const emit = (...args: unknown[]) =>
		state.bridge.commitLines("output", [args.map(String).join(" ")]);
	const sink: TerminalOutput = { log: emit, error: emit };
	ctx = { ...ctx, output: sink };

	const state: InkReplState = {
		ctx,
		options,
		registry,
		panel,
		// Assigned below once the bridge exists; handlers only run after that.
		bridge: null!,
		sink,
		muxAbort,
		connectedWorkspace,
		sessionListing: [],
		pendingContextBrief: null,
		alwaysApproveScopes: new Set(),
		runTediLabels: new Map(),
	};

	const bridge = new InkReplBridge({
		getRegistryCount: () => registry.count,
		getRegistryList: () => registry.list(),
		waitAll: () => registry.waitAll({ signal: muxAbort.signal }),
		dispatch: (line) => dispatchInkLine(state, line),
		getPanelStates: () => panel.getStates(),
		cancel: (homeRunId, reason) =>
			ctx.client.cancelHomeRun({ homeRunId, reason }),
		steer: (homeRunId, instruction) =>
			ctx.client.steerHomeRun({ homeRunId, instruction }),
		shouldShowThinking: shouldShowInkThinking,
		thinkingLabelFor: inkThinkingLabel,
		resolveApproval: (input) => resolveInkApproval(state, input),
		resolveQuestion: async (answer, onAccepted) => {
			const result = await dispatchInkLine(state, answer, onAccepted);
			if (result === "exit") {
				throw new Error("the session exited before the answer was sent");
			}
			if (result === "handled") onAccepted();
		},
	});
	state.bridge = bridge;

	// ── Conversation poller: surfaces proactive INBOX_WAKE messages ───────────
	// While the ink REPL is active, poll readHomeMessages on a slow interval.
	// When a new assistant message arrives that was NOT committed by the dispatch
	// path (e.g. a CTO result delivered via INBOX_WAKE), it surfaces in the
	// transcript automatically under the "kernel" speaker label.
	//
	// Seeding (mark existing messages seen) + poller start are deferred to a
	// background task AFTER render() below — the blocking seed read here was the
	// ~30s cold-start hang. A cold gateway must never delay the banner/prompt.
	let pollerFailureReported = false;
	const poller = new ConversationPoller({
		conversationId,
		intervalMs: 4_000,
		readMessages: async (cid) => {
			// Drive the unhealthy-only connection indicator off the persistent poll: a
			// successful read = connected; a connection-class failure = reconnecting
			// (the WS stream surfaces mid-turn "lost"). Mirrors Tedix OS's poll/SSE split.
			try {
				const result = await ctx.client.readHomeMessages({
					conversationId: cid,
				});
				bridge.setConnection("connected");
				return result;
			} catch (err) {
				if (isConnectionError(err)) bridge.setConnection("reconnecting");
				throw err; // keep the poller fail-soft (onError swallows below)
			}
		},
		onNewAssistantMessage: (msg) => {
			// Render markdown (fits wide tables to the terminal width) the same way
			// the dispatch path does, so a proactively-delivered result with a table
			// doesn't wrap into an unreadable dashes-and-pipes mess.
			const rendered = renderMarkdown(msg.content, ctx.color);
			const lines = rendered.split("\n").filter((l) => l.length > 0);
			if (lines.length === 0) return;
			// A surfaced assistant answer for a run the dispatch path is still
			// tracking means the server settled the turn while the CLI's settle
			// path stayed blind (stalled read / dropped WS). Treat it as turn
			// completion: settle the registry entry so backgroundSettleInk's
			// double-settle guard drops its own late commit, and drop the panel row.
			if (msg.runId) {
				const entry = registry.settle(msg.runId);
				if (entry) {
					panel.settle(msg.runId);
					registry.remove(msg.runId);
				}
			}
			// Attribute a delegation's async-completion (the tedi's own answer)
			// to the tedi — "● CTO" — using the label captured at dispatch/settle.
			// Other proactive messages (kernel updates, cross-session traffic with
			// no known label) keep the kernel speaker.
			const tediLabel =
				msg.runId && msg.id.endsWith(":async-completion:assistant")
					? state.runTediLabels.get(msg.runId)
					: undefined;
			// commitLines on a conversational speaker clears the thinking spinner
			// + streaming slot — the turn terminates the moment the answer lands.
			bridge.commitLines(tediLabel ?? "kernel", lines);
		},
		onError: (err) => {
			// Poll errors never crash the REPL. A CONNECTION-class blip is ordinary
			// and stays quiet, but anything else means proactive delivery is down —
			// the delegated answer this poller exists to surface will not arrive —
			// so say it once rather than leaving the operator to ask again.
			if (isConnectionError(err) || pollerFailureReported) return;
			pollerFailureReported = true;
			sink.error(
				`Proactive result delivery is not working in this session: ${errorText(err)}`,
			);
		},
	});
	// ── end conversation poller (seeded + started in the background below) ────

	const isScreenReaderEnabled = isTuiScreenReaderEnabled();
	const greeting = options
		? renderBanner({
				version: CLI_VERSION,
				workspace: connectedWorkspace,
				gatewayUrl: options.url,
				cwd: process.cwd(),
				color: ctx.color,
				columns: process.stdout.columns,
				screenReader: isScreenReaderEnabled,
			})
		: [`Tedix Home CLI (${conversationId})`, ...INTERACTIVE_KEY_HINTS];

	const slashCommands = interactiveSlashCommands();

	// Stop the early capture and distill it to printable text just before the
	// REPL mounts (ink attaches its own stdin listeners in render()).
	process.stdin.off("data", captureEarlyInput);
	const initialInput = Buffer.concat(earlyChunks)
		.toString("utf8")
		// Strip terminal escape sequences before mounting Ink.
		.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
		// Drop control characters such as Enter and Tab typed before mount.
		.replace(/[\x00-\x1f\x7f]/g, "");

	const { unmount, waitUntilExit } = render(
		createElement(InkRepl, {
			controller: bridge,
			greeting,
			slashCommands,
			...(initialInput ? { initialInput } : {}),
		}),
		{ ...INTERACTIVE_INK_RENDER_OPTIONS, isScreenReaderEnabled },
	);

	// Render-first startup: the banner is already on screen. Now seed the "seen"
	// message ids and start the poller off the critical path, so a cold gateway
	// can't stall the launch (this read was the ~30s cold-start hang).
	void (async () => {
		try {
			const seedPayload = await ctx.client.readHomeMessages({
				conversationId,
				limit: 50,
			});
			for (const msg of parseHomeMessagesPayload(seedPayload)) {
				bridge.markMessageSeen(msg.id);
			}
		} catch {
			// Non-fatal: the poller still works; the SEEN set grows monotonically.
		}
		bridge.startConversationPoller(poller);
	})();

	try {
		await waitUntilExit();
	} finally {
		unmount();
		if (process.stdout.isTTY && !isScreenReaderEnabled)
			eraseInteractiveComposer(process.stdout);
		bridge.stop();
		panel.stop();
		muxAbort.abort();
		if (registry.count > 0) {
			await registry.waitAll({ signal: muxAbort.signal }).catch(() => {});
		}
	}
}
