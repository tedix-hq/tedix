/**
 * Counts saved rows that name a billing read, or quote its answer, in every
 * store there is (Work bb615848). It takes hours of small pages, so a job runs
 * it and `billing_figure_stores` reports the totals. Counts only.
 */
import type { BaseContext } from "../rpc/context";
import { addRows, type CensusState } from "./billing-answer-census-state";
import { countBillingReadsPage } from "./production-reports-billing-figures";

const PAGE_MS = 12_000;

/** One page, and the state to go on from. A failed page is asked for again. */
export async function runCensusStep(
	context: BaseContext,
	state: CensusState,
): Promise<CensusState> {
	try {
		const page = await countBillingReadsPage(
			{
				context,
				organizationId: "",
				cursor: state.cursor ?? undefined,
				deadline: Date.now() + PAGE_MS,
				now: new Date(state.startedAt),
			},
			state.chats.map((chat) => {
				const at = chat.indexOf("|");
				return {
					tediId: chat.slice(0, at),
					conversationId: chat.slice(at + 1),
				};
			}),
		);
		return {
			...state,
			cursor: page.nextCursor,
			failures: 0,
			finishedAt: page.nextCursor === null ? new Date().toISOString() : null,
			totals: addRows(state.totals, page.rows),
			chats: [
				...new Set([
					...state.chats,
					...(page.chats ?? []).map(
						(chat) => `${chat.tediId}|${chat.conversationId}`,
					),
				]),
			],
		};
	} catch (error) {
		console.warn("[billing-answer-census] page failed", {
			at: state.cursor?.split(":")[0] ?? "core",
			error: error instanceof Error ? error.message : String(error),
		});
		return { ...state, failures: state.failures + 1 };
	}
}
