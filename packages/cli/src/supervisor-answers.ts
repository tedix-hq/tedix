import type { OfficeObservation } from "@tedix/api-contract/schemas/office-activity";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { statusEnded, statusSettings } from "./hooks/agent-status-files";
import {
	answersMessage,
	answerDeliveryPath,
	type PendingAnswer,
	undeliveredAnswers,
} from "./hooks/answer-delivery";
import { waitForInput } from "./hooks/await-input";
import {
	ackAnswers,
	type Binding,
	bindingFor,
	workTool,
} from "./hooks/decision-capture-calls";
import {
	captureStatePath,
	type DeliveryVia,
	peek,
	questionPath,
} from "./hooks/decision-capture-state";
import type { ReadJson } from "./hooks/cli-json-read";
import { CLI_VERSION } from "./shared";
import type { HostAgentDeps } from "./host-agent";
import {
	type LeadDelivery,
	type LeadDriver,
	type LeadHost,
} from "./supervise-delivery";
import { protectedResumeReason } from "./supervise-privacy";
import {
	answerAction,
	type LocalSession,
	localSessions,
} from "./supervise-questions";

export const DETAIL_TIMEOUT_MS = 15_000;
/** A failed delivery is retried after this long. */
export const DELIVERY_RETRY_MS = 10 * 60 * 1000;
const BINDING_TTL_MS = 10 * 60 * 1000;

type SessionReadDeps = Pick<HostAgentDeps, "env" | "read">;

export interface SupervisorAnswersState {
	deps: SessionReadDeps;
	log: (line: string) => void;
	driver: (host: LeadHost) => LeadDriver;
	deliver: (
		local: LocalSession,
		message: string,
		keys: string[],
	) => Promise<LeadDelivery>;
	bindings: Map<string, { at: number; binding: Binding | undefined }>;
	/** The last reason logged per answer, so each is logged once. */
	noted: Map<string, string>;
	officeReported: Set<string>;
	inputCursors: Map<string, Awaited<ReturnType<typeof waitForInput>>["cursor"]>;
	retryAt: Map<string, number>;
	/** Sessions with a headless resume still running. */
	resuming: Set<string>;
}

export function deliveryPath(
	env: NodeJS.ProcessEnv,
	local: LocalSession,
	key: string,
): string {
	return answerDeliveryPath(env, local.host, local.session, key);
}

function note(
	state: SupervisorAnswersState,
	answer: PendingAnswer,
	reason: string,
): void {
	if (state.noted.get(answer.responseId) === reason) return;
	state.noted.set(answer.responseId, reason);
	state.log(
		`answer ${answer.responseId} (question ${answer.requestId}, ${answer.host ?? "agent"} session ${answer.sessionId}): ${reason}`,
	);
}

async function observeAnswer(
	state: SupervisorAnswersState,
	binding: Binding,
	local: LocalSession,
	answer: PendingAnswer,
	reason: OfficeObservation["reason"],
	outcome: OfficeObservation["outcome"],
	now: number,
) {
	const settings = statusSettings(state.deps.env, {
		cwd: local.cwd,
		sessionId: local.session,
	});
	if (
		!settings?.profile ||
		settings.profile !== binding.workspace ||
		settings.organization !== binding.organization
	)
		return;
	const key = `office:${answer.responseId}:${reason}`;
	if (state.officeReported.has(key)) return;
	state.officeReported.add(key);
	if (state.officeReported.size > 500)
		state.officeReported.delete(state.officeReported.values().next().value!);
	try {
		await workTool(
			hookDeps(state.deps, local.cwd),
			binding,
			"record_office_operation",
			{
				id: randomUUID(),
				at: new Date(now).toISOString(),
				source: "supervisor",
				host: local.host,
				sessionKey:
					typeof local.status?.reportSession === "string"
						? local.status.reportSession
						: local.session,
				trigger: "reply_drain",
				outcome,
				reason,
				requestId: answer.requestId,
				responseId: answer.responseId,
				reporterVersion: CLI_VERSION,
			},
			1500,
		);
	} catch {
		// Offline metadata must never prevent or retry a delivery.
	}
}

/**
 * Reads that resolve their context from the session's checkout, as in its
 * hooks. The read gets `cwd` instead of this process changing directory:
 * `process.chdir` round trips made `getcwd` fail with EINTR under launchd.
 * Check protected-folder access before inspecting the checkout itself.
 */
export function reader(deps: SessionReadDeps, cwd: string): ReadJson {
	// Keep the bounded privacy check before filesystem reads: TCC can stall them.
	const blocked = protectedResumeReason(cwd, deps.env);
	return (args, timeoutMs, input) => {
		if (blocked) return Promise.reject(new Error(blocked));
		try {
			if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
		} catch {
			return Promise.reject(
				new Error(`session checkout is missing or unavailable: ${cwd}`),
			);
		}
		return deps.read(args, timeoutMs, input, {
			cwd,
			env: deps.env,
		});
	};
}

export function hookDeps(deps: SessionReadDeps, cwd: string) {
	return {
		env: deps.env,
		stdin: "",
		cwd,
		read: reader(deps, cwd),
		write: () => {},
	};
}

export async function bindingOf(
	state: SupervisorAnswersState,
	local: LocalSession,
	now: number,
): Promise<Binding | undefined> {
	const cached = state.bindings.get(local.session);
	if (cached && now - cached.at < BINDING_TTL_MS) return cached.binding;
	let binding: Binding | undefined;
	try {
		binding = await bindingFor(hookDeps(state.deps, local.cwd), local.session);
	} catch (error) {
		const reason = `${local.host} ${local.session}: no usable binding for answer delivery: ${(error as Error).message?.slice(0, 600)}`;
		if (state.noted.get(local.session) !== reason) {
			state.noted.set(local.session, reason);
			state.log(reason);
		}
	}
	state.bindings.set(local.session, { at: now, binding });
	return binding;
}

/**
 * Deliver the user's undelivered answers for this machine's sessions.
 * Returns the number of answers delivered in this pass.
 */
export async function drainAnswers(
	state: SupervisorAnswersState,
	now: number,
): Promise<number> {
	const counts = await Promise.all(
		localSessions(state.deps.env, now).map(async (local) => {
			const capture = captureStatePath(state.deps.env, local.session);
			const request = peek(capture) ?? peek(questionPath(capture));
			if (typeof request?.requestId !== "string") return 0;
			const binding = await bindingOf(state, local, now);
			if (!binding) return 0;
			const deps = hookDeps(state.deps, local.cwd);
			try {
				const page = await waitForInput(
					deps,
					binding,
					request.requestId,
					state.inputCursors.get(request.requestId),
				);
				state.inputCursors.set(request.requestId, page.cursor);
				if (
					page.reason === "timeout" ||
					!page.changes.some((change) => change.kind === "response")
				)
					return 0;
				let why = "";
				const answers = await undeliveredAnswers(
					deps,
					binding,
					{ sessionId: local.session },
					DETAIL_TIMEOUT_MS,
					(reason) => {
						why = reason;
					},
				);
				if (!answers) throw new Error(why);
				return deliverSession(state, binding, local, answers, now);
			} catch (error) {
				const key = `undelivered answers could not be read for ${binding.command.join(" ")}`;
				const reason = `${key}: ${String((error as Error).message).slice(0, 300)}`;
				if (state.noted.get(key) !== reason) {
					state.noted.set(key, reason);
					state.log(reason);
				}
				return 0;
			}
		}),
	);
	return counts.reduce((sum, count) => sum + count, 0);
}

async function deliverSession(
	state: SupervisorAnswersState,
	binding: Binding,
	local: LocalSession | undefined,
	answers: PendingAnswer[],
	now: number,
): Promise<number> {
	let ready = [
		...new Map(answers.map((answer) => [answer.responseId, answer])).values(),
	].filter((answer) => (state.retryAt.get(answer.responseId) ?? 0) <= now);
	for (const answer of answers)
		if (!ready.includes(answer))
			note(state, answer, "the last delivery failed; retrying later");
	const age = (answer: PendingAnswer) =>
		now - (Date.parse(answer.respondedAt) || now);
	if (!ready.length) return 0;
	if (!local) {
		for (const answer of ready)
			note(
				state,
				answer,
				"its originating session is not on this machine; left undelivered for that session's hooks",
			);
		return 0;
	}
	const responseKey = (id: string) =>
		`${binding.command.join(" ")}:${binding.user}:${id}`;
	const fresh: PendingAnswer[] = [];
	for (const answer of ready) {
		if (answer.host && answer.host !== local.host) {
			note(
				state,
				answer,
				"the originating host does not match this local session; left undelivered",
			);
			continue;
		}
		const path = deliveryPath(
			state.deps.env,
			local,
			responseKey(answer.responseId),
		);
		const saved = peek(path);
		if (saved?.via) {
			await ackAnswers(
				hookDeps(state.deps, local.cwd),
				binding,
				[answer.responseId],
				saved.via,
				DETAIL_TIMEOUT_MS,
			);
		} else if (existsSync(path)) {
			note(
				state,
				answer,
				"a previous delivery is unconfirmed; inspect the retained receipt before retrying",
			);
			await observeAnswer(
				state,
				binding,
				local,
				answer,
				"receipt_unconfirmed",
				"unknown",
				now,
			);
		} else fresh.push(answer);
	}
	ready = fresh;
	if (!ready.length) return 0;
	const working =
		local.status?.state === "working" && !statusEnded(local.status, now);
	const action = answerAction({
		host: local.host,
		ageMs: Math.max(...ready.map(age)),
		open: state.driver(local.host).open?.(local.nativeSession),
		working,
	});
	if (action.kind === "wait") {
		for (const answer of ready) note(state, answer, action.reason);
		await observeAnswer(
			state,
			binding,
			local,
			ready[0]!,
			working ? "working" : "session_unavailable",
			"deferred",
			now,
		);
		return 0;
	}
	const ids = ready.map((answer) => answer.responseId);
	const message = answersMessage(ready);
	const record = (via: DeliveryVia, acknowledged = false) =>
		ackAnswers(
			hookDeps(state.deps, local.cwd),
			binding,
			ids,
			via,
			DETAIL_TIMEOUT_MS,
			{
				acknowledged,
			},
		);
	const failed = (reason: string) => {
		for (const answer of ready) {
			state.retryAt.set(answer.responseId, now + DELIVERY_RETRY_MS);
			note(state, answer, reason);
		}
		return 0;
	};

	if (state.resuming.has(local.session)) {
		for (const answer of ready)
			note(state, answer, "a headless resume of this session is still running");
		await observeAnswer(
			state,
			binding,
			local,
			ready[0]!,
			"resume_running",
			"deferred",
			now,
		);
		return 0;
	}
	const run = await state.deliver(local, message, ids.map(responseKey));
	if (!run.via) {
		await observeAnswer(
			state,
			binding,
			local,
			ready[0]!,
			run.unconfirmed ? "queue_unconfirmed" : "delivery_failed",
			run.unconfirmed ? "unknown" : "failed",
			now,
		);
		return failed(
			run.reason ??
				"headless resume did not confirm this session; not delivered",
		);
	}
	const via = run.via;
	const acked = await record(via);
	await observeAnswer(
		state,
		binding,
		local,
		ready[0]!,
		"delivery_confirmed",
		"success",
		now,
	);
	for (const answer of ready)
		note(
			state,
			answer,
			`delivered to the ${local.host} session (${via})${acked ? "" : "; recording it failed"}`,
		);
	if (run.done) {
		state.resuming.add(local.session);
		void run.done.then(async (ok) => {
			state.resuming.delete(local.session);
			if (ok) await record(via, true);
			state.log(
				`${local.host} ${local.session}: headless turn on ${ids.length} answers ${ok ? "finished (acknowledged)" : "failed"}`,
			);
		});
	}
	return ready.length;
}
