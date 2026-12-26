/**
 * One-time clean-up of billing figures in saved agent runs (Work 053c8403).
 * Each step does one bounded page; the state between steps is a cursor, so a
 * cut-off run continues where it stopped. The same steps in `countOnly` mode
 * report how many saved answers are left.
 */
import type { DbClient } from "@tedix/db/client";
import {
	cleanupGroups,
	DERIVED_TABLES,
	eventStores,
	listWithheldReplies,
	nextBillingConversation,
	nextFigureRuns,
	recordBillingReads,
	withholdConversationEvents,
	withholdDerivedRows,
	withholdHomeEvents,
	type BillingConversation,
	type WithholdOptions,
} from "@tedix/db/queries/billing-figure-withholding";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import * as z from "zod";
import type { BaseContext } from "../rpc/orpc";
import { agentAdminFetch } from "../rpc/routers/tedis/runtime-admin";

const RUNTIME_TIMEOUT_MS = 25_000;

const CursorSchema = z.object({ createdAt: z.string(), id: z.string() });

const StateSchema = z.discriminatedUnion("phase", [
	/** Find the runs that read figures, one page of one store at a time. */
	z.object({
		phase: z.literal("find"),
		store: z.int(),
		kind: z.enum(["tool.started", "tool.completed"]),
		after: CursorSchema,
	}),
	/** Withhold their conversations' events. */
	z.object({
		phase: z.literal("events"),
		conversation: z.string(),
		store: z.int(),
		after: CursorSchema.nullable(),
	}),
	/** Withhold what those runs wrote elsewhere. */
	z.object({ phase: z.literal("runs"), after: z.string() }),
	/** Withhold the agent runtime's own copies. */
	z.object({
		phase: z.literal("runtime"),
		conversation: z.string(),
		after: z.string(),
	}),
	z.object({ phase: z.literal("done") }),
]);
export type WithholdingState = z.infer<typeof StateSchema>;

/** Where the clean-up job keeps its state. */
export const WITHHOLDING_CHECKPOINT = "billing-figure-withholding:pages";
const FIRST_PAGE = { createdAt: "", id: "" };
export const FIRST_WITHHOLDING_STATE: WithholdingState = {
	phase: "find",
	store: 0,
	kind: "tool.started",
	after: FIRST_PAGE,
};
export const FIRST_REMAINING_STATE = {
	phase: "events",
	conversation: "",
	store: 0,
	after: null,
} satisfies WithholdingState;

export function parseWithholdingState(value: string): WithholdingState {
	return StateSchema.parse(JSON.parse(value));
}

export interface WithholdingStep {
	next: WithholdingState;
	/** Rows this step changed, or would change, by store and table. */
	counts: Record<string, number>;
}

export async function runWithholdingStep(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	state: WithholdingState,
	options: WithholdOptions,
): Promise<WithholdingStep> {
	const { db } = context;
	const stores = eventStores(db);
	switch (state.phase) {
		case "find": {
			const store = stores[state.store];
			if (!store) return { next: FIRST_REMAINING_STATE, counts: {} };
			const { found, next } = await recordBillingReads(
				db,
				store,
				state.kind,
				state.after,
				options.now,
			);
			return {
				next: next
					? { ...state, after: next }
					: state.kind === "tool.started"
						? { ...state, kind: "tool.completed", after: FIRST_PAGE }
						: {
								phase: "find",
								store: state.store + 1,
								kind: "tool.started",
								after: FIRST_PAGE,
							},
				counts: { [`${store.name}:reads`]: found },
			};
		}
		case "events": {
			const conversation = await nextBillingConversation(
				db,
				state.conversation,
			);
			if (!conversation)
				return { next: { phase: "runs", after: "" }, counts: {} };
			const store = stores[state.store];
			if (!store)
				return {
					next: { ...FIRST_REMAINING_STATE, conversation: conversation.key },
					counts: {},
				};
			const page = await withholdConversationEvents(
				db,
				store,
				conversation,
				state.after,
				options,
			);
			return {
				next: page.next
					? { ...state, after: page.next }
					: { ...state, store: state.store + 1, after: null },
				counts: { [`${store.name}:tedi_runtime_events`]: page.matched },
			};
		}
		case "runs": {
			const runs = await nextFigureRuns(db, state.after);
			const last = runs.at(-1);
			if (!last)
				return {
					next: options.countOnly
						? { phase: "done" }
						: { phase: "runtime", conversation: "", after: "" },
					counts: {},
				};
			const counts: Record<string, number> = {};
			const add = (name: string, count: number) => {
				counts[name] = (counts[name] ?? 0) + count;
			};
			for (const { runs: group, scope, withoutFigures } of cleanupGroups(
				runs,
			)) {
				for (const table of DERIVED_TABLES)
					add(
						`core:${table.table}`,
						await withholdDerivedRows(
							db,
							table,
							group,
							withoutFigures,
							options,
						),
					);
				for (const store of stores)
					add(
						`${store.name}:kernel_runtime_events`,
						await withholdHomeEvents(db, store, group, scope, options),
					);
			}
			return { next: { phase: "runs", after: last.runId }, counts };
		}
		case "runtime": {
			const conversation = await nextBillingConversation(
				db,
				state.conversation,
			);
			if (!conversation) return { next: { phase: "done" }, counts: {} };
			if (!conversation.conversationId)
				return {
					next: { phase: "runtime", conversation: conversation.key, after: "" },
					counts: {},
				};
			const { replies, next } = await listWithheldReplies(
				db,
				conversation,
				state.after,
			);
			const counts = await withholdInRuntime(context, conversation, replies);
			return {
				next: next
					? { ...state, after: next }
					: { phase: "runtime", conversation: conversation.key, after: "" },
				counts,
			};
		}
		case "done":
			return { next: state, counts: {} };
	}
}

async function withholdInRuntime(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	conversation: BillingConversation,
	replies: { text: string; day: string }[],
): Promise<Record<string, number>> {
	const tedi = await getTediById(context.db, conversation.tediId);
	// A deleted agent's objects are deleted with it.
	if (!tedi) return { "agent_runtime:deleted_agents": 1 };
	const response = await agentAdminFetch(
		context as BaseContext,
		tedi,
		"/__admin/withhold-billing-figures",
		{
			method: "POST",
			body: {
				conversationId: conversation.conversationId,
				since: conversation.since,
				figuresSince: conversation.figuresSince,
				replies,
			},
			timeoutMs: RUNTIME_TIMEOUT_MS,
		},
	);
	if (!("ok" in response) || !response.ok)
		throw new Error("Agent runtime did not withhold its saved figures", {
			cause: "ok" in response ? `HTTP ${response.status}` : response.failure,
		});
	const body = response.json as Record<string, number>;
	return {
		"agent_runtime:conversation_records": Number(body.conversationRecords),
		"agent_runtime:parent_records": Number(body.parentRecords),
		"agent_runtime:daily_logs": Number(body.dailyLogs),
	};
}
