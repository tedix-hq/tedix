import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readAuthStatus } from "./auth-resolve";
import { codexQueuePath } from "./hooks/answer-delivery";
import { AWAIT_DRAFT_MAX_MS, AWAIT_MAX_MS } from "./hooks/await-input";
import { cliRead, type ReadJson } from "./hooks/cli-json-read";
import { peek } from "./hooks/decision-capture-state";
import { beginFileLock } from "./local-file-lock";
import { localSessionTraits } from "./local-session-traits";
import { parseOptions } from "./options";
import type { CodexDriver } from "./supervise-drivers";
import type { Candidate } from "./supervise-questions";
import { configDir, pause } from "./supervise-runtime";

export const HOST_AGENT_INTERVAL_MS = 30_000;
/** After `await-input` gave up, with a minute of grace for its last read. */
export const CODEX_IDLE_MS = AWAIT_DRAFT_MAX_MS + 60_000;
/** How long an open Codex window gets to take the queued message. */
export const QUEUE_PICKUP_MS = 45_000;
const QUEUE_POLL_MS = 3000;
/** Recheck a question without a deliverable draft at most this often. */
const RECHECK_MAX_MS = 10 * 60 * 1000;

/** Binding reads are local: avoid a full CLI child startup inside their 5 s budget. */
export const hostAgentRead: ReadJson = async (
	args,
	timeoutMs,
	input,
	options,
) => {
	if (
		args.length === 5 &&
		args[0] === "-w" &&
		args.slice(2).join(" ") === "auth status --json"
	)
		return JSON.parse(
			JSON.stringify(readAuthStatus(parseOptions(args).options)),
		);
	return cliRead(args, timeoutMs, input, {
		...options,
		env: {
			...(options?.env ?? process.env),
			TEDIX_CLI_COMPONENT: "supervisor",
		},
	});
};

export function draftIsDue(candidate: Candidate): boolean {
	return localSessionTraits(candidate.host).draftDelivery === "queue"
		? candidate.ageMs >= CODEX_IDLE_MS
		: candidate.ageMs >= AWAIT_MAX_MS;
}

export interface DraftRecheck {
	at: number;
	delay: number;
}

export function nextDraftRecheck(
	now: number,
	backoff: DraftRecheck | undefined,
): DraftRecheck {
	const delay = Math.min(
		(backoff?.delay ?? HOST_AGENT_INTERVAL_MS / 2) * 2,
		RECHECK_MAX_MS,
	);
	return { at: now + delay, delay };
}

interface CodexDeliveryDeps {
	env: NodeJS.ProcessEnv;
	codex: CodexDriver;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

export async function deliverToCodex(
	deps: CodexDeliveryDeps,
	session: string,
	message: string,
	cwd: string,
	onQueued?: () => void,
	deliveryKey?: string,
) {
	const key = createHash("sha256").update(session).digest("hex");
	const directory = join(configDir(deps.env), "supervisor", "codex-queue");
	const lock = beginFileLock(
		join(configDir(deps.env), "supervisor", "codex-locks", key),
	);
	try {
		if (!lock.ready()) return "queue-pending" as const;
		const receipt = deliveryKey
			? join(
					directory,
					`${createHash("sha256").update(`${session}:${deliveryKey}`).digest("hex")}.delivered.json`,
				)
			: undefined;
		const messageHash = createHash("sha256").update(message).digest("hex");
		if (receipt && existsSync(receipt)) {
			const saved = peek(receipt);
			if (saved?.messageHash !== messageHash) return "queue-pending" as const;
			if (saved.via === "codex_queue" || saved.via === "codex_resume")
				return saved.via;
			return "queue-pending" as const;
		}
		const outcome = await dispatchCodex(deps, session, message, cwd, onQueued);
		if (receipt && (outcome === "codex_queue" || outcome === "codex_resume"))
			writeFileSync(receipt, JSON.stringify({ messageHash, via: outcome }), {
				mode: 0o600,
			});
		return outcome;
	} finally {
		lock.release();
	}
}

async function dispatchCodex(
	deps: CodexDeliveryDeps,
	session: string,
	message: string,
	cwd: string,
	onQueued?: () => void,
): Promise<
	| "codex_queue"
	| "codex_resume"
	| "queue-failed"
	| "queue-pending"
	| "resume-failed"
> {
	const messageHash = createHash("sha256").update(message).digest("hex");
	const receipt = codexQueuePath(deps.env, session);
	const saved = peek(receipt);
	if (
		deps.codex.resolveTranscript &&
		!(await deps.codex.resolveTranscript(session))
	)
		return "queue-failed";
	if (
		existsSync(receipt) &&
		(!saved ||
			saved.messageHash !== messageHash ||
			typeof saved.id !== "string" ||
			typeof saved.offset !== "number")
	)
		return "queue-pending";
	const item = saved
		? { id: saved.id as string, offset: saved.offset as number }
		: await deps.codex.queue(session, message);
	if (!item) return "queue-failed";
	if (!saved) {
		mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 });
		writeFileSync(receipt, JSON.stringify({ ...item, messageHash }), {
			mode: 0o600,
		});
	}
	onQueued?.();
	const sleep = deps.sleep ?? pause;
	const now = () => (deps.now ?? Date.now)();
	const until = now() + QUEUE_PICKUP_MS;
	for (;;) {
		// Only the session transcript proves a window took it: Codex can drop a
		// queued item for a thread nobody has open without running it.
		if (deps.codex.received(session, message, item.offset)) {
			rmSync(receipt, { force: true });
			return "codex_queue";
		}
		if (now() + QUEUE_POLL_MS > until) break;
		await sleep(QUEUE_POLL_MS);
	}
	const withdrawn = deps.codex.withdraw(item.id);
	if (deps.codex.received(session, message, item.offset)) {
		rmSync(receipt, { force: true });
		return "codex_queue";
	}
	// A missing row or failed deletion does not prove another host isn't taking it.
	if (!withdrawn) return "queue-pending";
	rmSync(receipt, { force: true });
	return (await deps.codex.resume(session, message, cwd))
		? "codex_resume"
		: "resume-failed";
}
