/**
 * Opt-in decision capture for Claude Code and Codex.
 *
 * `capture-stop` triages an agent turn before opening an Interaction addressed
 * to the signed-in user. Unclassified turns stay in their chat and private ledger.
 * A captured question carries the turn's final message. `capture-reply` runs when the user submits the next prompt: it
 * answers that Interaction with the reply, so the pair becomes one durable
 * decision record.
 *
 * Before the question is created, the redacted turn is triaged by
 * `tedis.triage_agent_turn` (bounded, silent fallback) and the result travels in
 * the create payload as `metadata.triage`. While capture is enabled for the
 * chat, this hook also owns the Stop turn status (`applyTriagedStop`): urgent
 * turns notify, others do not, and `tedix hooks status` skips Stop.
 *
 * A "later" question also asks `tedis.request_agent_reply_draft` for a
 * tedi-drafted reply. The server marks each draft `delivery: "review"` (shown
 * in Tedix OS for the user to accept or edit) or `"auto"` (reversible,
 * non-urgent and within the session's auto-reply budget). An auto draft is
 * handed to the waiting agent by `await-input` (Claude Code) or `await-input`
 * (Codex); the question itself stays open for the user, and the user's
 * eventual chat reply to it cites the draft as `draftOutcome: "auto-sent"`.
 *
 * Recording happens only after `tedix setup agents context
 * enable-decision-capture` for the bound organization. Outside a bound
 * repository the same opt-in applies to the default organization (exactly one
 * resolvable, never guessed) and its one project inbox; the question then
 * names no repository. Text is redacted and
 * bounded before it leaves this machine and goes only to that organization.
 * Failures are silent: capture never blocks, delays or changes the session.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { markdownLineToPlainText } from "@tedix/api-contract/utils/markdown-plain-text";
import { codexThreadPath } from "../codex-thread";
import { AGENT_IDENTITY_ENV } from "../shared";
import { applyTriagedStop, type StatusDeps } from "./agent-status";
import { harnessOf, tailLines, TRANSCRIPT_TAIL } from "./agent-status-session";
import { type TriageResult } from "./agent-status-text";
import {
	acknowledgeDelivered,
	bindingFor,
	type Binding,
	call,
	labelReply,
	repositoryName,
	triageOf,
	triageTurn,
} from "./decision-capture-calls";
import {
	autoAnswered,
	interactionDetail,
	requestOf,
} from "./decision-capture-detail";
import {
	classify,
	declinedDraft,
	redact,
	REPLY_LIMIT,
} from "./decision-capture-redact";
import {
	autoDeliveryPath,
	captureStatePath,
	claim,
	claimReply,
	draftStatusPath,
	early,
	owed,
	peek,
	questionPath,
	recordLocalSession,
	type TurnState,
	typedPrompt,
	writeState,
} from "./decision-capture-state";
import { UUID } from "./hook-identifiers";
import {
	CAPTURE_EVENT_LIMIT,
	type HookDeps,
	hostEvent,
	isoSeconds,
	unattendedRun,
} from "./hook-io";
import { type JsonObject, isObject } from "./hook-json";

const SCHEMA = "tedix.decision-capture.v1";
const MESSAGE_LIMIT = 6000;
const EXPIRY_MS = 24 * 60 * 60 * 1000;
const EVENT_LIMIT = CAPTURE_EVENT_LIMIT;
const TRIAGE_TIMEOUT_MS = 6000;
const LABEL_TIMEOUT_MS = 3000;
const DRAFT_TIMEOUT_MS = 6000;
const DETAIL_TIMEOUT_MS = 3000;

/** Test seams: status side effects and gateway-call timeouts. */
export interface CaptureOptions {
	status?: Pick<StatusDeps, "spawn" | "platform" | "which" | "label" | "now">;
	codexTranscript?: typeof codexThreadPath;
	triageTimeoutMs?: number;
	labelTimeoutMs?: number;
	draftTimeoutMs?: number;
	detailTimeoutMs?: number;
}

function gitBranch(cwd: string): string {
	try {
		return execFileSync("git", ["-C", cwd, "branch", "--show-current"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 3000,
		})
			.trim()
			.slice(0, 200);
	} catch {
		return "";
	}
}

async function onReply(
	deps: HookDeps,
	session: string,
	binding: Binding,
	prompt: string,
	previous: TurnState,
	options: CaptureOptions,
	autoSent?: JsonObject,
): Promise<void> {
	const requestId = String(previous.requestId);
	const timeout = options.detailTimeoutMs ?? DETAIL_TIMEOUT_MS;
	const detail = await interactionDetail(deps, binding, requestId, timeout);
	// Answered in Tedix OS, cancelled or expired: never answer it twice. A
	// question a tedi's auto reply answered still takes the user's reply as
	// their correction (the server records it as non-resolving).
	if (detail && detail.state !== "open" && !autoAnswered(detail)) return;
	// A reply typed in the chat answers as typed. It cites a draft only when
	// that draft was auto-delivered to this agent for this same question.
	const cited =
		autoSent?.requestId === requestId &&
		typeof autoSent.draftId === "string" &&
		UUID.test(autoSent.draftId)
			? { draftId: autoSent.draftId, draftOutcome: "auto-sent" }
			: {};
	const [text, complete] = redact(prompt, REPLY_LIMIT);
	const clef =
		typeof previous.turnText === "string" && previous.turnText
			? await labelReply(
					deps,
					binding,
					previous.turnText,
					text,
					options.labelTimeoutMs ?? LABEL_TIMEOUT_MS,
				)
			: undefined;
	try {
		await call(
			deps,
			binding,
			"interaction-respond",
			{
				expectedRequestVersion: detail?.version ?? previous.version,
				responseKind: "answer",
				body: text,
				resolvesRequest: true,
				metadata: {
					schema: SCHEMA,
					source: "user-reply",
					host: previous.host ?? harnessOf({}, deps.env),
					sessionId: session,
					replyClass: classify(prompt),
					...(clef ? { replyClassClef: clef } : {}),
					replyComplete: complete,
					...cited,
				},
			},
			requestId,
		);
	} catch (error) {
		// A conflict because it was answered meanwhile is settled, not retried.
		const after = await interactionDetail(deps, binding, requestId, timeout);
		if (after && after.state !== "open") return;
		throw error;
	}
}

/**
 * A reply that arrived while this turn's question was being created waits in
 * the early file. Whoever claims the finished question answers it, once.
 */
async function answerEarlyReply(
	deps: HookDeps,
	session: string,
	binding: Binding,
	state: string,
	options: CaptureOptions,
): Promise<void> {
	const stored = early(state);
	if (!existsSync(stored)) return;
	const current = claim(state);
	if (!current) return;
	const reply = claim(stored);
	if (!reply || reply.token !== current.token) {
		writeState(state, current);
		return;
	}
	await onReply(deps, session, binding, reply.prompt, current, options);
}

/**
 * The question a host shows outside the closing message: Claude desktop's
 * next-step box, filled by its `wrap_up` tool. Without it the turn reads as a
 * status update, so neither the question nor the user's reply is recorded.
 */
export function nextStepAsk(transcript: unknown): string | undefined {
	if (typeof transcript !== "string" || !transcript) return undefined;
	for (const line of tailLines(transcript, TRANSCRIPT_TAIL)) {
		let row: unknown;
		try {
			row = JSON.parse(line);
		} catch {
			// A blank line, or the partial first line of the tail.
			continue;
		}
		if (!isObject(row) || !isObject(row.message)) continue;
		const content = row.message.content;
		if (row.type === "user") {
			// The prompt that started this turn ends the search; tool results do not.
			if (
				typeof content === "string" ||
				(Array.isArray(content) &&
					content.some((block) => isObject(block) && block.type === "text"))
			)
				return undefined;
			continue;
		}
		if (row.type !== "assistant" || !Array.isArray(content)) continue;
		for (const block of content) {
			if (
				!isObject(block) ||
				block.type !== "tool_use" ||
				typeof block.name !== "string" ||
				!/(?:^|__)wrap_up$/.test(block.name) ||
				!isObject(block.input)
			)
				continue;
			const ask = block.input.ask;
			if (typeof ask !== "string" || !ask.trim()) return undefined;
			const options = (
				Array.isArray(block.input.actions) ? block.input.actions : []
			).flatMap((action) =>
				isObject(action) &&
				typeof action.label === "string" &&
				action.label.trim()
					? [action.label.trim()]
					: [],
			);
			return `${ask.trim()}${options.length ? ` (options: ${options.join(" / ")})` : ""}`;
		}
	}
	return undefined;
}

async function onStop(
	deps: HookDeps,
	event: JsonObject,
	session: string,
	binding: Binding,
	state: string,
	options: CaptureOptions,
	settle: (triage: TriageResult) => Promise<void>,
): Promise<void> {
	const message = event.last_assistant_message;
	// Automated heartbeat turns are not decisions for the user.
	if (
		typeof message !== "string" ||
		!message.trim() ||
		/^\s*<heartbeat/.test(message)
	)
		return;
	// A question asked in the host's next-step box belongs to this turn too.
	const ask = nextStepAsk(event.transcript_path);
	const asked =
		ask && !message.includes(ask) ? `${message.trimEnd()}\n\n${ask}` : message;
	// A pending background turn will resume on its own; it is not waiting on the user yet.
	const background = event.background_tasks;
	if (
		background &&
		!(Array.isArray(background) && !background.length) &&
		!(isObject(background) && !Object.keys(background).length)
	)
		return;
	// Codex hooks configured globally carry no Codex environment; its turn_id does.
	const host = harnessOf(event, deps.env);
	// A question must belong to a stored chat that can receive its answer.
	if (
		host === "codex" &&
		!(await (options.codexTranscript ?? codexThreadPath)(session, deps.env))
	)
		return;
	// Only the first turn after an auto delivery can decline that draft.
	const auto = peek(autoDeliveryPath(state));
	const priorDraft = declinedDraft(message, auto);
	if (auto && !auto.judged)
		writeState(autoDeliveryPath(state), { ...auto, judged: true });
	const previous = claim(state);
	const kept = previous?.requestId ? claim(early(state)) : undefined;
	// Replies whose upload failed earlier are delivered now, oldest first. One
	// that fails again waits for the next turn end until its question expires.
	const owedAt = (deps.now ?? (() => new Date()))().getTime();
	const stored: unknown = claim(owed(state))?.replies;
	const replies: JsonObject[] = Array.isArray(stored)
		? stored.filter((reply) => isObject(reply) && owedAt - reply.at < EXPIRY_MS)
		: [];
	if (kept && kept.token === previous!.token)
		replies.push({ turn: previous, prompt: kept.prompt, at: owedAt });
	while (replies.length) {
		const { prompt, turn } = replies[0]!;
		try {
			await onReply(deps, session, binding, prompt, turn, options);
		} catch {
			// The new turn still opens below.
			break;
		}
		replies.shift();
	}
	if (replies.length) writeState(owed(state), { replies });
	// An earlier turn the agent moved past without a reply is left to expire.
	// No close is possible from a hook: a question accepts only an answer, which
	// would put words in the user's name, and cancel needs interactive approval.
	// Mark the turn as waiting before any network call, so a reply typed while
	// the question is still being created is kept instead of lost.
	const token = randomUUID().replaceAll("-", "");
	const cwd = typeof event.cwd === "string" ? event.cwd : deps.cwd;
	recordLocalSession(deps.env, session, host, cwd);
	rmSync(early(state), { force: true });
	rmSync(questionPath(state), { force: true });
	rmSync(draftStatusPath(state), { force: true });
	writeState(state, { pending: token });
	const [text, complete] = redact(asked, MESSAGE_LIMIT, "tail");
	// Triage only the redacted text, then settle the turn status before the
	// slower create so an urgent turn notifies without waiting on it.
	const classified = await triageTurn(
		deps,
		binding,
		text,
		options.triageTimeoutMs ?? TRIAGE_TIMEOUT_MS,
	);
	// A next-step box question waits on the user whatever the classifier makes
	// of the long message above it.
	const triage: TriageResult =
		ask && classified.status === "ok" && classified.attentionKind === "fyi"
			? { ...classified, attentionKind: "needs_you" }
			: classified;
	await settle(triage);
	if (triage.status !== "ok" || triage.attentionKind === "fyi") {
		// Status updates and unclassified turns stay in their chat/private ledger.
		rmSync(state, { force: true });
		return;
	}
	// Outside a bound repository the question names none (lessons: `general`).
	// The Git origin names the repository; a worktree or clone folder name does not.
	const repository =
		binding.contextSource === "default"
			? null
			: repositoryName(binding.origin, binding.root);
	const firstLine =
		message
			.trim()
			.split(/\r\n|\r|\n/)
			.map(markdownLineToPlainText)
			.find(Boolean) ?? "Agent turn ended";
	const [first] = redact(firstLine, 160);
	const now = (deps.now ?? (() => new Date()))();
	const payload: JsonObject = {
		kind: "question",
		subject: `${repository ?? "session"} · ${host} waiting: ${first}`.slice(
			0,
			300,
		),
		prompt: text,
		requestedFrom: { type: "user", id: binding.user },
		expiresAt: isoSeconds(new Date(now.getTime() + EXPIRY_MS), true),
		metadata: {
			schema: SCHEMA,
			source: "agent-turn-end",
			host,
			sessionId: session,
			turnId: String(event.turn_id || "").slice(0, 100) || null,
			repository,
			branch: (deps.branch ?? gitBranch)(cwd),
			messageComplete: complete,
			triage,
			...(priorDraft ? { priorDraft } : {}),
		},
	};
	if (binding.workItemId) payload.workItemId = binding.workItemId;
	else payload.projectId = binding.projectId;
	const request = requestOf(
		await call(deps, binding, "interaction-create", payload),
	);
	writeState(state, {
		requestId: request.id,
		version: request.version,
		token,
		host,
		turnText: text,
		...(host === "opencode" ? { turnId: event.turn_id } : {}),
	});
	writeState(questionPath(state), { requestId: request.id, token, host });
	await answerEarlyReply(deps, session, binding, state, options);
	// This turn ran on any answers the session was handed: they are acknowledged.
	try {
		await acknowledgeDelivered(
			deps,
			binding,
			state,
			options.detailTimeoutMs ?? DETAIL_TIMEOUT_MS,
		);
	} catch {
		// Best effort; kept for the next turn end.
	}
	// Only a question still waiting on the user gets a tedi-drafted reply; the
	// server closes one whose turn asked nothing instead (`acknowledged`).
	const status =
		triage.urgency === "later" && peek(state)?.requestId === request.id
			? await requestDraft(deps, binding, request.id, options)
			: "none";
	writeState(draftStatusPath(state), { requestId: request.id, status });
}

/** What the turn's draft request did; read by the await hooks and the supervisor. */
type DraftStatus = "queued" | "acknowledged" | "none";

/**
 * Ask a tedi to draft a reply. `queued`: the server decides whether the draft
 * is reviewed in Tedix OS or auto-delivered to the agent. `acknowledged`: the
 * turn asked nothing, so the server closed the question with no delivery and
 * nothing waits on it. Not deployed, ineligible or slow: `none`.
 */
async function requestDraft(
	deps: HookDeps,
	binding: Binding,
	requestId: string,
	options: CaptureOptions,
): Promise<DraftStatus> {
	try {
		const result = await call(
			deps,
			binding,
			"agent-reply-draft-request",
			{ requestId },
			undefined,
			options.draftTimeoutMs ?? DRAFT_TIMEOUT_MS,
		);
		return result.status === "queued" || result.status === "acknowledged"
			? result.status
			: "none";
	} catch {
		// Silent: the question stands without a draft.
		return "none";
	}
}

export async function runDecisionCapture(
	mode: "stop" | "reply",
	deps: HookDeps,
	options: CaptureOptions = {},
): Promise<void> {
	// Status labels read the host's own environment, as `tedix hooks status` does.
	const hostEnv = { ...deps.env };
	// Interactions are addressed to the signed-in user, who alone may answer them.
	// An exported external-agent identity would create rows the user cannot resolve.
	for (const key of AGENT_IDENTITY_ENV) delete deps.env[key];
	let owned: JsonObject | undefined;
	let settled = false;
	const settle = async (triage?: TriageResult): Promise<void> => {
		if (!owned || settled) return;
		settled = true;
		try {
			await applyTriagedStop(
				{ env: hostEnv, stdin: deps.stdin, cwd: deps.cwd, ...options.status },
				owned,
				triage ?? triageOf(undefined, 0),
			);
		} catch {
			// Status is best effort, like the status hook.
		}
	};
	try {
		const { event, session } = hostEvent(deps.stdin, deps.env, EVENT_LIMIT, {
			requireIdentity: true,
		});
		// Nobody attends `claude -p` or `codex exec`: no question goes to the inbox.
		if (unattendedRun(event, hostEnv)) return;
		const id = session!;
		const state = captureStatePath(deps.env, id);
		// A typed reply ends the run of consecutive auto replies.
		const autoSent =
			mode === "reply" && typedPrompt(event.prompt)
				? claim(autoDeliveryPath(state))
				: undefined;
		const claimed = mode === "reply" ? claimReply(event, state) : undefined;
		if (mode === "reply" && !claimed) return;
		const binding = await bindingFor(
			deps,
			id,
			mode === "stop"
				? () => {
						owned = event;
					}
				: undefined,
		);
		if (!binding) return;
		if (mode === "stop") {
			await onStop(deps, event, id, binding, state, options, settle);
		} else if (claimed === "early") {
			// The turn end may have finished creating the question meanwhile.
			await answerEarlyReply(deps, id, binding, state, options);
		} else {
			const [prompt, current] = claimed!;
			try {
				await onReply(deps, id, binding, prompt, current, options, autoSent);
			} catch (error) {
				// Keep the reply so the next turn end retries it.
				writeState(early(state), { token: current.token, prompt });
				writeState(state, current);
				if (autoSent) writeState(autoDeliveryPath(state), autoSent);
				throw error;
			}
		}
	} catch {
		// Capture is best effort and never surfaces in the session.
	} finally {
		// An owned Stop always gets exactly one status, from the regex classifier
		// when triage never ran (skipped turn, failed check or failed read).
		await settle();
	}
}
