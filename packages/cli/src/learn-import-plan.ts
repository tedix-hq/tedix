import type { AgentSessionDecision } from "@tedix/api-contract/schemas/agent-session-decisions";
import type { OrganizationTarget } from "./agent-context-targets";
import { classify } from "./hooks/decision-capture-redact";
import {
	emptyUnrouted,
	routedTarget,
	sessionLocator,
	targetKey,
	type Unrouted,
} from "./learn-location";
import {
	type Harness,
	type Json,
	type SessionFile,
	parseClaudeSession,
	parseCodexSession,
	parseLines,
	sha,
} from "./learn-sessions";

export interface ImportPlan {
	files: number;
	sessions: Record<Harness, number>;
	skippedSessions: Record<string, number>;
	pairs: number;
	byTarget: Map<
		string,
		{ target: OrganizationTarget; decisions: AgentSessionDecision[] }
	>;
	unrouted: Unrouted;
}

/** Extract, route and dedupe every pair; reads local files only. */
export function planImport(input: {
	files: SessionFile[];
	since?: string;
	limit?: number;
	targets: Map<string, OrganizationTarget>;
	defaultTarget: OrganizationTarget | undefined;
	originOf?: (directory: string) => string | null | undefined;
	read?: (path: string) => Json[];
}): ImportPlan {
	const plan: ImportPlan = {
		files: input.files.length,
		sessions: { "claude-code": 0, codex: 0 },
		skippedSessions: {},
		pairs: 0,
		byTarget: new Map(),
		unrouted: emptyUnrouted(),
	};
	const seen = new Set<string>();
	const locateSession = sessionLocator(input.originOf);
	const read = input.read ?? parseLines;
	const full = () => input.limit !== undefined && plan.pairs >= input.limit;
	for (const file of input.files) {
		if (full()) break;
		let rows: Json[];
		try {
			rows = read(file.path);
		} catch {
			continue;
		}
		const session =
			file.harness === "codex"
				? parseCodexSession(rows)
				: parseClaudeSession(rows);
		if (session.skipped) {
			plan.skippedSessions[session.skipped] =
				(plan.skippedSessions[session.skipped] ?? 0) + 1;
			continue;
		}
		const pairs = session.pairs.filter(
			(p) => !input.since || p.occurredAt >= input.since,
		);
		if (pairs.length === 0) continue;
		plan.sessions[session.harness]++;
		const location = locateSession(session);
		const target = routedTarget(location, input, plan.unrouted, pairs.length);
		if (!target) continue;
		const key = targetKey(target);
		for (const p of pairs) {
			// Forks and resumed sessions replay turns: one pair per reply moment.
			const identity = `${session.harness}\n${p.occurredAt}\n${sha(p.reply)}`;
			if (seen.has(identity)) continue;
			seen.add(identity);
			if (full()) break;
			let bucket = plan.byTarget.get(key);
			if (!bucket) {
				bucket = { target, decisions: [] };
				plan.byTarget.set(key, bucket);
			}
			bucket.decisions.push({
				harness: session.harness,
				sessionId: session.sessionId,
				turnId: p.turnId,
				repository: location.kind === "repo" ? location.repository : null,
				...(session.branch ? { branch: session.branch.slice(0, 200) } : {}),
				topic: classify(p.reply),
				occurredAt: new Date(p.occurredAt).toISOString(),
				agentMessage: p.agentMessage,
				reply: p.reply,
			});
			plan.pairs++;
		}
	}
	return plan;
}
