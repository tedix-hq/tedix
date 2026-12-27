import {
	countUnstampedKernelConversations,
	listKernelConversationOpeningTurns,
	listUnstampedKernelConversations,
} from "@tedix/db/queries/kernel-conversations/origins";
import {
	judgeKernelConversationOpening,
	type KernelConversationOpeningVerdict,
} from "../rpc/routers/kernel/conversation-origin";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

const BATCH = 40;

/**
 * Read-only: what a backfill of unstamped conversation origins can prove.
 * The cursor is the last row id read; counts are per page.
 */
export async function runConversationOriginPreflight(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const shapes = input.cursor
		? []
		: (await countUnstampedKernelConversations(db)).map((shape) => ({
				check: "unstamped_rows",
				...shape,
			}));
	const verdicts = new Map<
		KernelConversationOpeningVerdict | "unreadable",
		number
	>();
	const count = (verdict: KernelConversationOpeningVerdict | "unreadable") =>
		verdicts.set(verdict, (verdicts.get(verdict) ?? 0) + 1);
	let afterId = input.cursor ?? null;
	let done = false;
	let slowestMs = 0;
	while (!done && Date.now() + slowestMs < input.deadline) {
		const started = Date.now();
		const candidates = await listUnstampedKernelConversations(db, {
			afterId,
			limit: BATCH,
		});
		for (const [organizationId, rows] of Map.groupBy(
			candidates,
			(row) => row.organizationId,
		)) {
			const [first, ...rest] = rows;
			if (!first) continue;
			try {
				const turns = Map.groupBy(
					await listKernelConversationOpeningTurns(db, organizationId, [
						first,
						...rest,
					]),
					(turn) => turn.conversationId,
				);
				for (const row of rows)
					count(
						judgeKernelConversationOpening(
							row.createdAt,
							turns.get(row.conversationId) ?? [],
						),
					);
			} catch (error) {
				console.warn("[production-reports] opening turns unreadable", error);
				for (const _ of rows) count("unreadable");
			}
		}
		afterId = candidates.at(-1)?.id ?? afterId;
		done = candidates.length < BATCH;
		slowestMs = Math.max(slowestMs, Date.now() - started);
	}
	return {
		rows: [
			...shapes,
			...[...verdicts].map(([verdict, rows]) => ({
				check: "opening_turn",
				verdict,
				rows,
			})),
		],
		complete: done,
		nextCursor: done ? null : afterId,
		store: "postgres",
	};
}
