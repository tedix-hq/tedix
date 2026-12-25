import { MACHINE_ONLINE_WINDOW_MS } from "@tedix/api-contract/schemas/machine-constants";
import type { Machine } from "@tedix/api-contract/schemas/machines";
import { localSessionAnswerDelivery } from "@tedix/api-contract/utils/local-session-delivery";
import type {
	AgentSession,
	AgentSessionList,
} from "@/components/agent-session-labels";

/**
 * The computer a person started a session on. `unknown` when nothing but the
 * session itself ever reported from it: its silence then has no known cause.
 */
export interface SessionHost {
	name: string;
	state: "online" | "offline" | "unknown";
	lastSeenAt: string;
}

const APP_NAMES: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	opencode: "OpenCode",
	devin: "Devin",
	cursor: "Cursor",
	antigravity: "Antigravity",
};

/** A session that later claims Work reports again under `<harness>:<key>`. */
const hostKey = (session: AgentSession) =>
	`${session.harness}:${session.sessionKey.replace(`${session.harness}:`, "")}`;

const later = (a: string, b: string) =>
	Date.parse(a) >= Date.parse(b) ? a : b;

function sessionHosts(
	sessions: readonly AgentSession[],
	machines: readonly Machine[],
	now: Date,
) {
	const reported = new Map(
		machines.map((machine) => [machine.machineName.toLowerCase(), machine]),
	);
	const hosts = new Map<string, SessionHost>();
	for (const { machineName, lastEventAt } of sessions) {
		if (!machineName) continue;
		const key = machineName.toLowerCase();
		const machine = reported.get(key);
		const seen = hosts.get(key)?.lastSeenAt ?? machine?.lastSeenAt;
		const lastSeenAt = seen ? later(seen, lastEventAt) : lastEventAt;
		// A session report proves the computer was up, also with its runner off.
		const recent =
			now.getTime() - Date.parse(lastSeenAt) <= MACHINE_ONLINE_WINDOW_MS;
		hosts.set(key, {
			name: machineName,
			state:
				machine?.online || recent ? "online" : machine ? "offline" : "unknown",
			lastSeenAt,
		});
	}
	return hosts;
}

/**
 * Chat's Sessions: Tedix-managed threads and runs with Work, then the sessions
 * a person started in a local agent app, one row per chat. A session on an
 * offline computer cannot be working or waiting, so it reads as idle.
 */
export function chatSessions(
	managed: AgentSessionList,
	discovered: readonly AgentSession[],
	machines: readonly Machine[],
	now: Date,
): AgentSessionList {
	const newest = new Map<string, AgentSession>();
	for (const session of discovered) {
		const current = newest.get(hostKey(session));
		if (!current || current.lastEventAt < session.lastEventAt)
			newest.set(hostKey(session), session);
	}
	const hosts = sessionHosts(discovered, machines, now);
	const sessions = [
		...managed.sessions.filter(
			(session) =>
				!session.machineName &&
				session.workItemId &&
				(session.harness === "t3" || session.harness === "tedi"),
		),
		...[...newest.values()].map((session): AgentSession => {
			const host = hosts.get(session.machineName?.toLowerCase() ?? "");
			return {
				...session,
				host,
				effectiveState:
					host?.state === "offline" && session.effectiveState !== "ended"
						? "idle"
						: session.effectiveState,
			};
		}),
	].sort((a, b) =>
		a.effectiveState === "needs_you" && b.effectiveState === "needs_you"
			? a.stateSince.localeCompare(b.stateSince)
			: b.lastEventAt.localeCompare(a.lastEventAt),
	);
	return { ...managed, sessions };
}

/** What Tedix can read from and send to a session it did not start. */
export function sessionCapabilities(session: AgentSession): {
	read: string;
	reply: string;
} {
	const app = APP_NAMES[session.harness] ?? session.harness;
	const delivery = localSessionAnswerDelivery(session.harness);
	const reply = {
		"queue-or-resume": `When this chat asks you a question, your answer in Tedix is queued in it, or resumes it if it is closed.`,
		"resume-when-closed": `When this chat asks you a question, your answer in Tedix reaches it at its next pause, or resumes it if it is closed.`,
		resume: `When this chat asks you a question, your answer in Tedix resumes it.`,
	};
	return {
		read: session.telemetry
			? "Status, latest request and result, tools and token use."
			: "Status and latest activity.",
		reply: [
			delivery ? reply[delivery] : `Tedix cannot send answers to ${app}.`,
			`Open ${app} to send it anything else.`,
			delivery && session.host?.state === "offline"
				? "Answers wait until this computer is back online."
				: null,
		]
			.filter(Boolean)
			.join(" "),
	};
}
