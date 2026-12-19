import { isAuthError } from "./operator/runtime-errors";
import { gatewayHost } from "./banner";
import type { CommandContext } from "./command-types";
import { findCommand } from "./commands";
import { printRunPayload } from "./commands-run-read";
import { approvalScopeKey, expandFileMentions } from "./composer";
import {
	getCurrentWorkspace,
	listWorkspaces,
	setCurrentWorkspace,
} from "./credential-store";
import { errorText } from "./format-trace-inspect";
import {
	type HomeRunSummary,
	isSettledHomeStatus,
	summarizeHomePayload,
} from "./home-payload";
import { isPendingHomeApproval } from "./home-run-approval";
import { askHomeOnce, HomeSubmissionUnresolvedError } from "./home-submission";
import {
	formatInkInteractiveHelp,
	printInFlightRunSnapshot,
	printWorkspaceList,
} from "./interactive-ink-format";
import { handleInkSessionCommand } from "./interactive-ink-sessions";
import {
	askHumanQuestion,
	claimTerminalRunForInteractiveRead,
	commitInkSendResult,
} from "./interactive-ink-settle";
import {
	type InkReplState,
	presentInkApproval,
	presentInkQuestion,
	resolveInkApproval,
	trackBackgroundRun,
} from "./interactive-ink-state";
import { firstWord } from "./shared";

// Non-blocking dispatch — same logic as in runInteractive's TTY branch.
export async function dispatchInkLine(
	state: InkReplState,
	line: string,
	onAnswerAccepted?: () => void,
): Promise<"exit" | "dispatched" | "handled"> {
	const {
		ctx,
		panel,
		registry,
		bridge,
		sink,
		muxAbort,
		connectedWorkspace,
		runTediLabels,
	} = state;
	if (line === "/exit") return "exit";

	// /runs: list in-flight
	if (line === "/runs" || line.startsWith("/runs ")) {
		const arg = line.startsWith("/runs ") ? line.slice(6).trim() : "";
		if (arg) {
			const state = panel.findByPrefix(arg);
			if (!state) {
				const inFlight = registry.list();
				const match = inFlight.find(
					(e) => e.homeRunId.startsWith(arg) || e.label.startsWith(arg),
				);
				if (match) {
					sink.log(
						`  ${match.homeRunId}  ${match.label}  (${registry.elapsed(match)} elapsed)`,
					);
				} else {
					sink.log(`No in-flight run matching "${arg}".`);
				}
				return "handled";
			}
			const snap = panel.snapshot();
			const row = snap.find((l) => l.includes(state.entry.label));
			if (row) sink.log(row);
			const entry = state.entry;
			sink.log(
				`  homeRunId=${entry.homeRunId}  conversationId=${entry.conversationId}  elapsed=${registry.elapsed(entry)}`,
			);
			if (state.summary?.status) {
				sink.log(`  status=${state.summary.status}`);
			}
			if (state.tokens !== undefined) {
				sink.log(`  tokens=${state.tokens}`);
			}
			if (state.childTotal !== undefined && state.childTotal > 0) {
				sink.log(
					`  children=${state.childDone}/${state.childTotal} done  failed=${state.childFailed ?? 0}`,
				);
			}
			return "handled";
		}
		printInFlightRunSnapshot(panel, sink);
		return "handled";
	}

	if (line === "/activity" || line.startsWith("/activity ")) {
		const mode = line.startsWith("/activity ")
			? line.slice("/activity ".length).trim()
			: "";
		if (!mode) {
			bridge.cycleActivityMode();
			sink.log(
				"Activity view cycled. Use /activity compact|full|errors or Ctrl-G.",
			);
			return "handled";
		}
		if (mode !== "compact" && mode !== "full" && mode !== "errors") {
			sink.error("Usage: /activity compact|full|errors");
			return "handled";
		}
		bridge.setActivityMode(mode);
		sink.log(`Activity view: ${mode}.`);
		return "handled";
	}

	// /wait: block until all settle
	if (line === "/wait" || line.startsWith("/wait ")) {
		const n = registry.count;
		if (n === 0) {
			sink.log("No in-flight runs to wait for.");
		} else {
			sink.log(`Waiting for ${n} in-flight run(s)…`);
			await registry.waitAll({ signal: muxAbort.signal });
			sink.log("All runs settled.");
		}
		return "handled";
	}

	// /workspaces: distinguish the current connection from persisted selection.
	if (line === "/workspaces") {
		printWorkspaceList(connectedWorkspace, sink);
		return "handled";
	}

	// /use [<workspace>]: switch the active workspace (no arg → list).
	if (line === "/use" || line.startsWith("/use ")) {
		const target = line.startsWith("/use ") ? line.slice(5).trim() : "";
		if (!target) {
			printWorkspaceList(connectedWorkspace, sink);
			sink.log("Switch with /use <name>, then restart tedix to connect.");
			return "handled";
		}
		const ws = listWorkspaces().find((w) => w.name === target);
		if (!ws) {
			const names = listWorkspaces()
				.map((w) => w.name)
				.join(", ");
			sink.error(
				`No workspace "${target}". Logged in: ${names || "(none — run `tedix login`)"}.`,
			);
			return "handled";
		}
		if (target === getCurrentWorkspace()) {
			sink.log(`Already selected ${target} for the next launch.`);
			sink.log(`This session remains connected to ${connectedWorkspace}.`);
			return "handled";
		}
		setCurrentWorkspace(target);
		sink.log(
			`✓ Selected ${target} · ${gatewayHost(ws.mcpUrl ?? "")} for the next launch.`,
		);
		sink.log(
			`This session remains connected to ${connectedWorkspace}; restart tedix to connect to the selected workspace.`,
		);
		return "handled";
	}

	if (await handleInkSessionCommand(state, line)) return "handled";

	// /help
	if (line === "/help") {
		sink.log(formatInkInteractiveHelp());
		return "handled";
	}

	// Other slash commands
	if (line.startsWith("/")) {
		const [name, rest] = firstWord(line.slice(1));
		if (name === "approve" || name === "reject") {
			const [homeRunId] = firstWord(rest);
			if (!homeRunId) {
				sink.error(`${name} requires a homeRunId`);
				return "handled";
			}
			try {
				const pending = summarizeHomePayload(
					await ctx.client.readHomeRun(homeRunId),
				);
				const targetLabel = pending?.targetTediLabel?.trim() || "Home";
				await resolveInkApproval(state, {
					homeRunId,
					decision: name,
					rememberForSession: false,
					scope: pending ? approvalScopeKey(pending) : "approval",
					targetLabel,
				});
				bridge.commitLines("system", [
					name === "approve"
						? `${targetLabel} approved. Dispatching…`
						: `${targetLabel} delegation rejected.`,
				]);
			} catch (error) {
				bridge.commitLines("error", [`Approval failed — ${errorText(error)}`]);
			}
			return "handled";
		}
		// `/run` can race the background settler at the exact terminal edge.
		// Read once, then claim the registry latch before rendering. If the
		// settler already claimed it, stay silent instead of duplicating the answer.
		if (name === "run") {
			const [homeRunId] = firstWord(rest);
			if (!homeRunId) {
				sink.error("run requires a homeRunId");
				return "handled";
			}
			const wasTracked = registry
				.list()
				.some((entry) => entry.homeRunId === homeRunId);
			if (wasTracked) {
				try {
					const payload = await ctx.client.readHomeRun(homeRunId);
					const summary = summarizeHomePayload(payload);
					const outcome = claimTerminalRunForInteractiveRead({
						bridge,
						homeRunId,
						panel,
						registry,
						status: summary?.status,
						wasTracked,
					});
					if (outcome === "print") printRunPayload(payload, ctx);
				} catch (error) {
					sink.error(errorText(error));
				}
				return "handled";
			}
		}
		const spec = findCommand(name);
		if (spec) {
			try {
				await spec.handler(rest, ctx);
			} catch (error) {
				sink.error(errorText(error));
			}
			return "handled";
		}
		sink.error(`Unknown command /${name}. Type /help for commands.`);
		return "handled";
	}

	// Plain text → non-blocking dispatch
	const { text: expandedText, attached, skipped } = expandFileMentions(line);
	if (attached.length > 0) {
		sink.log(`  ↳ attached ${attached.length} file(s): ${attached.join(", ")}`);
	}
	if (skipped.length > 0) {
		sink.log(
			`  ↳ skipped @${skipped.join(", @")} (not a readable file — missing, a directory, binary, or >64KB)`,
		);
	}
	// /compact handoff: prepend the captured brief to the first message of the
	// fresh session so the kernel starts with the carried-over context.
	let text = expandedText;
	if (state.pendingContextBrief) {
		text = `[Compacted context from the previous session]\n${state.pendingContextBrief}\n\n---\n\n${text}`;
		state.pendingContextBrief = null;
		sink.log("  ↳ attached compacted context from the previous session");
	}

	let summary: HomeRunSummary;
	try {
		const dispatched = await askHomeOnce({
			client: ctx.client,
			content: text,
			conversationId: ctx.conversationId,
			metadata: {
				source: "tedix-cli",
				cwd: process.cwd(),
				mode: "interactive",
			},
		});
		summary = dispatched.summary;
		if (dispatched.recovered) {
			bridge.commitLines("system", [
				"Reconnected to the accepted run. Your message was not resent.",
			]);
		}
	} catch (error) {
		if (onAnswerAccepted) throw error;
		if (isAuthError(error)) {
			bridge.commitLines("error", [
				"Authentication failed. Run `tedix login` or check your gateway credentials.",
			]);
			return "handled";
		}
		if (error instanceof HomeSubmissionUnresolvedError) {
			bridge.commitLines("error", [error.message]);
			return "handled";
		}
		bridge.commitLines("error", [
			`Couldn't send that message — ${errorText(error)}. Press ↑ to edit and resend.`,
		]);
		return "handled";
	}

	onAnswerAccepted?.();

	// Seed the parent output-message id IMMEDIATELY so the poller never
	// re-surfaces the ack ("On it — delegating…") mid-flight as a duplicate
	// turn. Deliberately NOT markRunSeen: the run's later async-completion
	// message (`:async-completion:assistant` — the delegated tedi's actual
	// result) must still surface through the poller.
	bridge.markMessageSeen(`${summary.homeRunId}:assistant`);
	if (summary.delegatedTediId && summary.targetTediLabel?.trim()) {
		runTediLabels.set(summary.homeRunId, summary.targetTediLabel.trim());
	}

	if (isPendingHomeApproval(summary)) {
		await presentInkApproval(state, summary);
		return "dispatched";
	}

	if (isSettledHomeStatus(summary.status)) {
		if (askHumanQuestion(summary)) {
			presentInkQuestion(state, summary);
			return "dispatched";
		}
		commitInkSendResult(summary, ctx, bridge);
		return "dispatched";
	}

	// Non-blocking path: register + background settle.
	const label = line.slice(0, 40);
	trackBackgroundRun(state, summary, label, ctx.conversationId);

	return "dispatched";
}
