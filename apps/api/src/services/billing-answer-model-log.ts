/**
 * Counts the model calls whose saved prompt can hold a billing answer. The AI
 * gateway keeps the text of calls, and a prompt repeats the whole chat, so
 * every call of a chat after its first billing read counts. No Tedix screen or
 * tool shows these texts; people with the Cloudflare account can open them.
 */
import { hashAnalyticsLabel } from "@tedix/api-contract/schemas/facet-turn-analytics";
import { sessionKeyFromTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { nextBillingConversation } from "@tedix/db/queries/billing-figure-withholding";
import {
	type AiGatewayLogsResponse,
	GATEWAY_LOG_PAGE_TIMEOUT_MS,
} from "../jobs/gateway-log-client";
import { MODEL_LOG_TRACK } from "./billing-answer-census-state";
import type { BillingReadsPage } from "./production-reports-billing-figures";
import type { ProductionReportRunInput } from "./production-reports-types";

/** Over more days at once the gateway leaves out calls it finds by label. */
const WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const CONCURRENCY = 4;
/** Time the calls of one more chat may take. */
const CHAT_RESERVE_MS = 8_000;

/** How many calls carry both labels in one window. */
async function countCalls(
	env: ProductionReportRunInput["context"]["env"],
	labels: string[],
	from: number,
	to: number,
): Promise<number> {
	const query = new URLSearchParams({
		per_page: "1",
		meta_info: "true",
		filters: JSON.stringify([
			{
				key: "created_at",
				operator: "gt",
				value: [new Date(from - 1).toISOString()],
			},
			{
				key: "created_at",
				operator: "lt",
				value: [new Date(to).toISOString()],
			},
			...labels.map((label) => ({
				key: "metadata.value",
				operator: "eq",
				value: [label],
			})),
		]),
	});
	const response = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai-gateway/gateways/${encodeURIComponent(env.AI_GATEWAY_LLM_ID)}/logs?${query}`,
		{
			headers: { Authorization: `Bearer ${env.CF_AI_GATEWAY_TOKEN}` },
			signal: AbortSignal.timeout(GATEWAY_LOG_PAGE_TIMEOUT_MS),
		},
	);
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Model call count failed: HTTP ${response.status}`);
	}
	const { result_info: info } =
		(await response.json()) as AiGatewayLogsResponse;
	if (typeof info?.total_count !== "number")
		throw new Error("Model call count has no total");
	return info.total_count;
}

/** The next chats with a billing read, each with all its windows. */
export async function countModelCalls(
	input: ProductionReportRunInput,
): Promise<BillingReadsPage> {
	const { env, db } = input.context;
	const store = MODEL_LOG_TRACK;
	let chats = 0;
	let calls = 0;
	let cursor = input.cursor ?? "";
	const page = (nextCursor: string | null): BillingReadsPage => ({
		rows: [{ store, blocksRead: chats, rows: calls }],
		complete: nextCursor === null,
		nextCursor,
	});
	if (!env.CF_AI_GATEWAY_TOKEN || !env.AI_GATEWAY_LLM_ID)
		return { rows: [{ store, failed: 1 }], complete: false, nextCursor: null };
	do {
		const chat = await nextBillingConversation(db, cursor);
		if (!chat) return page(null);
		if (chat.figuresSince && chat.conversationId) {
			const labels = [
				hashAnalyticsLabel(
					sessionKeyFromTediConversationId({
						conversationId: chat.conversationId,
						tediRef: chat.tediId,
					}),
				),
				chat.tediId,
			];
			const end = input.now.getTime();
			const windows: number[] = [];
			for (
				let from = Date.parse(chat.figuresSince);
				from < end;
				from += WINDOW_MS
			)
				windows.push(from);
			for (let at = 0; at < windows.length; at += CONCURRENCY) {
				const counts = await Promise.all(
					windows
						.slice(at, at + CONCURRENCY)
						.map((from) =>
							countCalls(env, labels, from, Math.min(from + WINDOW_MS, end)),
						),
				);
				calls += counts.reduce((sum, count) => sum + count, 0);
			}
			chats++;
		}
		cursor = chat.key;
	} while (input.deadline - Date.now() > CHAT_RESERVE_MS);
	return page(cursor);
}
