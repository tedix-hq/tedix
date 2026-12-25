import { ATTENTION_COPY } from "@tedix/api-contract/utils/attention-copy";
import type { WorkAgentSessionEffectiveStateSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { ListWorkAgentSessionsResultSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { AgentsConfig } from "@tedix/api-contract/schemas/os-session-apps";
import type * as z from "zod";
import type { SessionHost } from "@/lib/discovered-sessions";
import { formatCount, formatPercent, formatUsd } from "@/lib/format";
import { dayKey } from "@/lib/time";

type SessionList = z.output<typeof ListWorkAgentSessionsResultSchema>;
export type AgentSession = SessionList["sessions"][number] & {
	/** Chat only: the computer of a session a person started themselves. */
	host?: SessionHost;
};
export type AgentSessionList = Omit<SessionList, "sessions"> & {
	sessions: AgentSession[];
};
export type BoardState = Exclude<
	z.output<typeof WorkAgentSessionEffectiveStateSchema>,
	"ended"
>;

export const AGENT_HARNESS_LABEL: Record<string, string> = {
	"claude-code": ATTENTION_COPY.local_claude,
	codex: ATTENTION_COPY.local_codex,
	t3: "Local · T3",
	cursor: "Local · Cursor",
	antigravity: "Local · Antigravity",
	opencode: "Local · OpenCode",
	devin: ATTENTION_COPY.local_devin,
	tedi: "Tedi",
	skill: "Skill",
};

/** What needs the owner first, quiet sessions last. */
const URGENCY = new Map<BoardState, number>(
	(["needs_you", "error", "done", "working", "idle"] as const).map(
		(state, index) => [state, index],
	),
);

/** Rows in urgency order; sessions within a state keep the API's order. */
export function sortAgentSessions(
	sessions: readonly AgentSession[],
	includeEnded = false,
): AgentSession[] {
	return sessions
		.filter(
			(session) =>
				includeEnded || session.effectiveState !== "ended" || session.telemetry,
		)
		.map((session, index) => ({ session, index }))
		.sort(
			(a, b) =>
				(URGENCY.get(a.session.effectiveState as BoardState) ?? URGENCY.size) -
					(URGENCY.get(b.session.effectiveState as BoardState) ??
						URGENCY.size) || a.index - b.index,
		)
		.map(({ session }) => session);
}

export function laneDailyTotals(sessions: readonly AgentSession[], now: Date) {
	const day = (at: string) => dayKey(new Date(at).toISOString());
	const lanes = sessions.flatMap((s) =>
		s.telemetry && day(s.telemetry.startedAt) === day(now.toISOString())
			? [s.telemetry]
			: [],
	);
	const measured = lanes.filter((l) => l.usage !== null);
	const priced = lanes.filter((l) => l.estimatedCostUsd !== null);
	const settled = lanes.filter((l) => l.outcome !== null);
	return {
		lanes: lanes.length,
		measuredLanes: measured.length,
		pricedLanes: priced.length,
		tokens: measured.reduce((n, l) => n + l.usage!.input + l.usage!.output, 0),
		unmeasured: lanes.length - measured.length,
		cost: priced.reduce((n, l) => n + l.estimatedCostUsd!, 0),
		unpriced: lanes.length - priced.length,
		successRate: settled.length
			? settled.filter((l) => l.outcome === "succeeded").length / settled.length
			: null,
	};
}

export function formatMeasuredTotals(
	totals: ReturnType<typeof laneDailyTotals>,
): string | null {
	const hasMeasured =
		totals.measuredLanes > 0 ||
		totals.pricedLanes > 0 ||
		totals.successRate !== null;
	if (!hasMeasured) return null;
	const parts: string[] = [];
	if (totals.lanes > 0) {
		parts.push(
			`${formatCount(totals.lanes)} ${totals.lanes === 1 ? "runner" : "runners"}`,
		);
	}
	if (totals.measuredLanes > 0) {
		parts.push(`${formatCount(totals.tokens)} measured tokens`);
	}
	if (totals.pricedLanes > 0) {
		parts.push(`${formatUsd(totals.cost)} estimated`);
	}
	if (totals.successRate !== null) {
		parts.push(`${formatPercent(totals.successRate)} run success`);
	}
	return `Today: ${parts.join(" · ")}`;
}
export function sessionHarnesses(
	sessions: readonly { harness: string }[],
	configured?: readonly string[],
): string[] {
	return configured
		? [...configured]
		: [...new Set(sessions.map((row) => row.harness))].sort();
}

/** What a row shows about one session, derived once for table and phone. */
export function describeSession(
	session: AgentSession,
	projectNames: ReadonlyMap<string, string>,
	sessionControls?: boolean,
) {
	const lane = session.telemetry;
	const executor = lane?.executor ?? session.harness;
	const harnessLabel = AGENT_HARNESS_LABEL[executor] ?? executor;
	const cleanLabel = session.label.trim();
	const title = cleanLabel || harnessLabel;
	const meta = [
		cleanLabel
			? sessionControls && session.harness === "tedi"
				? "Hosted · Tedi"
				: harnessLabel
			: null,
		session.host?.name,
		session.projectId ? projectNames.get(session.projectId) : null,
		sessionControls ? lane?.provider : null,
		lane?.model?.trim() || null,
		lane?.reasoningEffort ? `${lane.reasoningEffort} reasoning` : null,
	]
		.filter((part): part is string => Boolean(part))
		.join(" · ");
	const brief = session.brief || lane?.brief || session.summary;
	const activityLine =
		brief
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean) ?? "";
	const facts = lane
		? [
				lane.outcome,
				lane.usage
					? `${formatCount(lane.usage.input + lane.usage.output)} tokens`
					: null,
				lane.estimatedCostUsd !== null
					? `${formatUsd(lane.estimatedCostUsd)} estimated`
					: null,
			].filter((part): part is string => Boolean(part))
		: [];
	return {
		executor,
		harnessLabel,
		title,
		meta,
		brief,
		activityLine,
		facts,
		taskTitle: session.workItemTitle?.trim() || null,
	};
}

export type SessionView = ReturnType<typeof describeSession>;

/** Filters affect rows, state counts and telemetry totals together. */
export function filterAgentSessions(
	data: AgentSessionList,
	config: AgentsConfig,
	selected = { project: "all", state: "all", harness: "all" },
): AgentSessionList {
	const sessions = data.sessions.filter(
		(session) =>
			(!config.projectId || session.projectId === config.projectId) &&
			(!config.states || config.states.includes(session.effectiveState)) &&
			(!config.harnesses || config.harnesses.includes(session.harness)) &&
			(selected.project === "all" || session.projectId === selected.project) &&
			(selected.state === "all" || session.effectiveState === selected.state) &&
			(selected.harness === "all" || session.harness === selected.harness),
	);
	const counts: AgentSessionList["counts"] = {
		needs_you: 0,
		error: 0,
		done: 0,
		working: 0,
		idle: 0,
		ended: 0,
	};
	for (const session of sessions) counts[session.effectiveState] += 1;
	return { sessions, counts };
}
