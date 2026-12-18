import type {
	AgentDecision,
	AgentDecisionJournalConfig,
	ListAgentDecisionsResult,
} from "@tedix/api-contract/schemas/agent-decisions";
import type { ActivityFeedItem } from "@tedix/api-contract/schemas/os-activity-feed";
import {
	agentDecisionFeedItems,
	agentDecisionReviewText,
	agentDecisionsFromEvents,
	agentDecisionStandings,
} from "@tedix/api-contract/utils/agent-decision-journal";
import type { DbQueryClient } from "@tedix/db/query-client";
import { listAgentDecisionJournal } from "@tedix/db/queries/agent-decisions";
import { getDecisionLearningConfig } from "@tedix/db/queries/decision-learning-config";
import type { BaseContext } from "../rpc/orpc";
import {
	viewerDecisionScopes,
	type JournalContext,
} from "./agent-decision-journal-identity";

const DAY_MS = 86_400_000;
const STANDING_WINDOW_MS = 30 * DAY_MS;

export async function readJournalDecisions(
	db: DbQueryClient,
	orgId: string,
	input: Omit<Parameters<typeof listAgentDecisionJournal>[1], "organizationId">,
	config: AgentDecisionJournalConfig,
): Promise<AgentDecision[]> {
	const events = await listAgentDecisionJournal(db, {
		organizationId: orgId,
		...input,
	});
	return agentDecisionsFromEvents(events, config);
}

export async function listAgentDecisions(
	context: Pick<BaseContext, "db">,
	orgId: string,
	input: { since?: string; decisionClass?: string; limit: number },
	now = new Date(),
): Promise<ListAgentDecisionsResult> {
	const config = (await getDecisionLearningConfig(context.db, orgId))
		.agentDecisions;
	const since = input.since ?? new Date(now.getTime() - DAY_MS).toISOString();
	const [recent, history] = await Promise.all([
		readJournalDecisions(
			context.db,
			orgId,
			{ since, limit: input.limit },
			config,
		),
		readJournalDecisions(
			context.db,
			orgId,
			{
				since: new Date(now.getTime() - STANDING_WINDOW_MS).toISOString(),
				limit: 300,
			},
			config,
		),
	]);
	const decisions = input.decisionClass
		? recent.filter((d) => d.decisionClass === input.decisionClass)
		: recent;
	return {
		decisions,
		classes: agentDecisionStandings(history, config).filter((standing) =>
			decisions.some((d) => d.classId === standing.classId),
		),
		summary: agentDecisionReviewText(decisions),
	};
}

/** The viewer's own agents' decisions of the last three days, for the Feed. */
export async function agentDecisionFeed(
	context: JournalContext,
	orgId: string,
	now = new Date(),
): Promise<ActivityFeedItem[]> {
	const recordedBy = await viewerDecisionScopes(context, orgId);
	if (!recordedBy) return [];
	const config = (await getDecisionLearningConfig(context.db, orgId))
		.agentDecisions;
	const decisions = await readJournalDecisions(
		context.db,
		orgId,
		{
			since: new Date(now.getTime() - 3 * DAY_MS).toISOString(),
			limit: 50,
			recordedBy,
		},
		config,
	);
	return agentDecisionFeedItems(decisions);
}
