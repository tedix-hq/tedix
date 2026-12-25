import type { Machine } from "@tedix/api-contract/schemas/machines";
import { expect, it } from "vite-plus/test";
import type { AgentSession } from "@/components/agent-session-labels";
import { chatSessions, sessionCapabilities } from "./discovered-sessions";

const NOW = new Date("2026-12-25T12:00:00.000Z");
const HOUR_AGO = "2026-12-25T11:00:00.000Z";
const MINUTE_AGO = "2026-12-25T11:59:00.000Z";

const session = (fields: Partial<AgentSession>): AgentSession => ({
	id: fields.sessionKey ?? "row",
	harness: "codex",
	sessionKey: "row",
	label: "",
	state: "working",
	effectiveState: "working",
	summary: "",
	projectId: null,
	workItemId: null,
	stateSince: HOUR_AGO,
	lastEventAt: HOUR_AGO,
	...fields,
});
const machine = (machineName: string, online: boolean): Machine => ({
	machineName,
	executors: [],
	lastSeenAt: online ? MINUTE_AGO : HOUR_AGO,
	cliVersion: null,
	machineTools: [],
	online,
});
const list = (managed: AgentSession[], discovered: AgentSession[]) =>
	chatSessions(
		{
			sessions: managed,
			counts: {
				needs_you: 0,
				error: 0,
				done: 0,
				working: 0,
				idle: 0,
				ended: 0,
			},
		},
		discovered,
		[machine("Studio", true), machine("Laptop", false)],
		NOW,
	).sessions;

it("lists each local chat once beside managed threads", () => {
	const own = session({ sessionKey: "own", machineName: "Studio" });
	const claimed = session({
		sessionKey: "codex:own",
		machineName: "Studio",
		lastEventAt: MINUTE_AGO,
	});
	const rows = list(
		[
			session({ harness: "t3", sessionKey: "thread", workItemId: "work" }),
			// A Codex lane, and the caller's own session in the unscoped read.
			session({ sessionKey: "lane", workItemId: "work" }),
			own,
		],
		[{ ...own, effectiveState: "ended" }, claimed],
	);
	expect(rows.map((row) => row.sessionKey)).toEqual(["codex:own", "thread"]);
});

it("calls a computer offline only when its runner stopped and nothing reported since", () => {
	const rows = list(
		[],
		[
			session({ sessionKey: "offline", machineName: "laptop" }),
			session({ sessionKey: "no-runner", machineName: "Mini" }),
			session({ sessionKey: "online", machineName: "Studio" }),
		],
	);
	expect(
		rows.map((row) => [row.sessionKey, row.host?.state, row.effectiveState]),
	).toEqual([
		["offline", "offline", "idle"],
		["no-runner", "unknown", "working"],
		["online", "online", "working"],
	]);
	expect(rows[0]?.host?.lastSeenAt).toBe(HOUR_AGO);

	const [reporting] = list(
		[],
		[session({ machineName: "Laptop", lastEventAt: MINUTE_AGO })],
	);
	expect(reporting?.host?.state).toBe("online");
});

it("describes only what each agent app supports", () => {
	const reply = (harness: AgentSession["harness"]) =>
		sessionCapabilities(session({ harness })).reply;
	expect(reply("codex")).toContain("queued");
	expect(reply("claude-code")).toContain("next pause");
	expect(reply("opencode")).toContain("resumes it");
	expect(reply("cursor")).toContain("cannot send answers");
	expect(sessionCapabilities(session({ harness: "opencode" })).read).toBe(
		"Status and latest activity.",
	);
});
