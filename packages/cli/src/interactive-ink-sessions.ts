import { StatusSpinner } from "./activity";
import { parseHomeMessagesPayload } from "./conversation-poll-page";
import { errorText } from "./format-trace-inspect";
import { askHomeOnce } from "./home-submission";
import {
	type InkReplState,
	freshSessionId,
	inlineSettleOptions,
	parseSessionRows,
	switchSession,
	threadAliasFor,
} from "./interactive-ink-state";
import { resolveThread } from "./thread-store";
import { waitForSettlement } from "./turn-settlement";

/** Handle /sessions, /resume, /new, /rename and /compact. Returns false for any other line. */
export async function handleInkSessionCommand(
	state: InkReplState,
	line: string,
): Promise<boolean> {
	const { ctx, sink, bridge } = state;
	// /sessions [search]: list Home conversations (sessions) for switching.
	if (line === "/sessions" || line.startsWith("/sessions ")) {
		const search = line.startsWith("/sessions ") ? line.slice(10).trim() : "";
		try {
			const payload = await ctx.client.listHomeConversations({
				limit: 20,
				...(search ? { search } : {}),
			});
			state.sessionListing = parseSessionRows(payload);
		} catch (error) {
			sink.error(`Couldn't list sessions — ${errorText(error)}`);
			return true;
		}
		if (state.sessionListing.length === 0) {
			sink.log(
				search ? `No sessions matching “${search}”.` : "No sessions yet.",
			);
			return true;
		}
		bridge.showSessionPicker(
			state.sessionListing.map((row) => ({
				id: row.id,
				title: row.title || threadAliasFor(row.id) || "(untitled)",
				...(row.lastMessageAt ? { lastMessageAt: row.lastMessageAt } : {}),
			})),
			ctx.conversationId,
		);
		return true;
	}

	// /resume <n|id|threadName>: switch to another session.
	if (line === "/resume" || line.startsWith("/resume ")) {
		const arg = line.startsWith("/resume ") ? line.slice(8).trim() : "";
		if (!arg) {
			sink.log(
				"Usage: /resume <n|conversationId|threadName> — run /sessions to list.",
			);
			return true;
		}
		let target: string | null = null;
		const n = Number.parseInt(arg, 10);
		if (
			Number.isInteger(n) &&
			String(n) === arg &&
			n >= 1 &&
			n <= state.sessionListing.length
		) {
			target = state.sessionListing[n - 1]?.id ?? null;
		}
		target ??= resolveThread(arg);
		if (!target) {
			const hit = state.sessionListing.find(
				(row) => row.id === arg || row.id.startsWith(arg) || row.title === arg,
			);
			target = hit?.id ?? (arg.includes(":") ? arg : null);
		}
		if (!target) {
			sink.error(
				`No session matching “${arg}”. Run /sessions first, or pass a full conversation id.`,
			);
			return true;
		}
		if (target === ctx.conversationId) {
			sink.log("Already in that session.");
			return true;
		}
		// Land with context: replay the tail of the resumed transcript
		// (best-effort) in transcript voice (›/●), oldest → newest. Sort by
		// createdAt instead of trusting server order — the previous blind
		// reverse() flipped an already-chronological payload into
		// answers-before-questions.
		try {
			const payload = await ctx.client.readHomeMessages({
				conversationId: target,
				limit: 8,
			});
			const messages = parseHomeMessagesPayload(payload)
				.filter((m) => (m.content ?? "").trim())
				.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
			for (const msg of messages.slice(-8)) {
				const first = (msg.content ?? "").split("\n")[0] ?? "";
				const preview = first.length > 100 ? `${first.slice(0, 100)}…` : first;
				sink.log(msg.role === "user" ? `› ${preview}` : `● ${preview}`);
			}
		} catch {
			// context preview is decorative
		}
		switchSession(state, target);
		return true;
	}

	// /new [name]: start a fresh session (empty kernel context)
	// and wipe the visible transcript back to the banner — the new session
	// starts on a clean canvas, Claude-Code style.
	if (line === "/new" || line.startsWith("/new ")) {
		const name = line.startsWith("/new ") ? line.slice(5).trim() : "";
		state.pendingContextBrief = null;
		const announcement = switchSession(
			state,
			freshSessionId(name || undefined),
			"fresh context",
			false,
		);
		bridge.clearTranscript([announcement]);
		return true;
	}

	// /rename <title>: set the server-side session title (Tedix OS + /sessions).
	if (line === "/rename" || line.startsWith("/rename ")) {
		const title = line.startsWith("/rename ") ? line.slice(8).trim() : "";
		if (!title) {
			sink.log("Usage: /rename <new title>");
			return true;
		}
		try {
			await ctx.client.renameConversation({
				conversationId: ctx.conversationId,
				title,
			});
			sink.log(
				`✓ Renamed this session to “${title}” (shows in /sessions and Tedix OS).`,
			);
		} catch (error) {
			sink.error(`Rename failed — ${errorText(error)}`);
		}
		return true;
	}

	// /compact [focus]: create an explicit cross-session handoff. Tedix Home
	// does not currently expose an in-place context-pruning operation, so this
	// command must never pretend the original durable conversation was trimmed.
	if (line === "/compact" || line.startsWith("/compact ")) {
		const focus = line.startsWith("/compact ") ? line.slice(9).trim() : "";
		try {
			const { summary: initial } = await askHomeOnce({
				client: ctx.client,
				content: `Produce a compact context brief of this conversation for a session handoff: key facts, decisions, open items, and any ids worth keeping.${focus ? ` Prioritize this focus: ${focus}.` : ""} Reply with only the brief.`,
				conversationId: ctx.conversationId,
				metadata: { source: "tedix-cli", mode: "compact" },
			});
			// The brief is consumed here, never rendered as a turn — suppress both
			// the ack and any later poller surfacing for this run.
			bridge.markMessageSeen(`${initial.homeRunId}:assistant`);
			bridge.markRunSeen(initial.homeRunId);
			const quiet = new StatusSpinner({ animate: false, quiet: true });
			const settled = await waitForSettlement(
				ctx.client,
				initial.homeRunId,
				initial,
				inlineSettleOptions(state),
				ctx.color,
				quiet,
			);
			const brief = settled.assistantText?.trim();
			if (!brief) throw new Error("Home returned no summary");
			state.pendingContextBrief = brief;
			const announcement = switchSession(
				state,
				freshSessionId(),
				"compacted",
				false,
			);
			await bridge.rebuildTranscript([
				announcement,
				"Fresh session started. The handoff brief will be attached to your next message; the original session remains resumable.",
			]);
		} catch (error) {
			sink.error(`Compaction failed — ${errorText(error)}`);
		}
		return true;
	}
	return false;
}
