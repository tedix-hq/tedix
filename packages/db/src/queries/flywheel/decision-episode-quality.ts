import type { DecisionEpisodeProjection } from "./decision-episodes";

export interface DecisionEpisodeQuality {
	episodeCount: number;
	decisionsWithoutFacts: number;
	pendingOutcomes: number;
	episodesWithoutWorkItems: number;
	episodesWithoutToolCalls: number;
	/** WS1 proof gate: episodes with NO runId, work item, or tool-call ref. */
	episodesWithoutExecutionLinks: number;
	/** WS1 proof gate: completed-success episodes carrying a proof ref. */
	episodesWithProofRefs: number;
	episodesWithPayments: number;
	averageEdgesPerEpisode: number;
	gaps: string[];
}

function rate(count: number, total: number): number {
	if (total <= 0) return 0;
	return Math.min(1, Math.round((count / total) * 1000) / 1000);
}

export function buildDecisionEpisodeQuality(
	episodes: DecisionEpisodeProjection[],
): DecisionEpisodeQuality {
	const episodeCount = episodes.length;
	const decisionsWithoutFacts = episodes.filter(
		(episode) => episode.factIds.length === 0,
	).length;
	const pendingOutcomes = episodes.filter(
		(episode) => episode.outcomeStatus === "pending",
	).length;
	const episodesWithoutWorkItems = episodes.filter(
		(episode) => episode.workItemIds.length === 0,
	).length;
	const episodesWithoutToolCalls = episodes.filter(
		(episode) => episode.toolCallCount === 0,
	).length;
	// WS1 proof gate: the write-time invariant is observable here — fresh
	// episodes must all carry >=1 execution link.
	const episodesWithoutExecutionLinks = episodes.filter(
		(episode) =>
			!episode.runId &&
			episode.workItemIds.length === 0 &&
			episode.toolCallRefs.length === 0,
	).length;
	const episodesWithProofRefs = episodes.filter(
		(episode) => episode.proofRef !== null,
	).length;
	const episodesWithPayments = episodes.filter(
		(episode) => episode.paymentEventCount > 0,
	).length;
	const averageEdgesPerEpisode =
		episodeCount === 0
			? 0
			: Math.round(
					(episodes.reduce((sum, episode) => sum + episode.edges.length, 0) /
						episodeCount) *
						100,
				) / 100;
	const rateFor = (count: number) => rate(count, Math.max(episodeCount, 1));
	const gaps = [
		episodeCount === 0 ? "no recent decision episodes" : null,
		rateFor(decisionsWithoutFacts) > 0.3
			? "many decisions lack cited facts"
			: null,
		rateFor(pendingOutcomes) > 0.5
			? "many decisions are still missing outcomes"
			: null,
		rateFor(episodesWithoutWorkItems) > 0.8
			? "decision episodes rarely link to Work Items"
			: null,
		rateFor(episodesWithoutToolCalls) > 0.8
			? "decision episodes rarely link to tool execution"
			: null,
		episodesWithoutExecutionLinks > 0
			? "some decision episodes carry NO execution link (predate the WS1 write invariant)"
			: null,
		averageEdgesPerEpisode < 2 && episodeCount > 0
			? "episode graph is thin"
			: null,
	].filter((gap): gap is string => Boolean(gap));

	return {
		episodeCount,
		decisionsWithoutFacts,
		pendingOutcomes,
		episodesWithoutWorkItems,
		episodesWithoutToolCalls,
		episodesWithoutExecutionLinks,
		episodesWithProofRefs,
		episodesWithPayments,
		averageEdgesPerEpisode,
		gaps,
	};
}
