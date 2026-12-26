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
	keepFileRevision,
	nextFigureRuns,
	nextFileRevisions,
	QUOTING_TABLES,
	readdressFileRevision,
	recordBillingReads,
	withholdConversationEvents,
	withholdDerivedRows,
	withholdHomeEvents,
	withholdQuotedReads,
	withholdSkillRuns,
	type BillingConversation,
	type FileRevision,
	type WithholdOptions,
} from "@tedix/db/queries/billing-figure-withholding";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import type { WorkspaceOutputRuntime } from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { withoutQuotedReads } from "@tedix/api-contract/utils/withheld-billing";
import * as z from "zod";
import type { BaseContext } from "../rpc/orpc";
import {
	hydrateOutputRevision,
	storeOutputRevisionBody,
} from "./os-output-revision-body-store";
import { agentAdminFetch } from "../rpc/routers/tedis/runtime-admin";

const RUNTIME_TIMEOUT_MS = 25_000;
const RuntimeCountsSchema = z.object({
	conversationRecords: z.int().nonnegative(),
	parentRecords: z.int().nonnegative(),
	dailyLogs: z.int().nonnegative(),
});

const CursorSchema = z.object({ createdAt: z.string(), id: z.string() });

const StepSchema = z.discriminatedUnion("phase", [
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
	/** Withhold results of skill runs whose code used a billing read. */
	z.object({ phase: z.literal("skills"), after: z.string() }),
	/** Withhold the agent runtime's own copies. */
	z.object({
		phase: z.literal("runtime"),
		conversation: z.string(),
		after: z.string(),
	}),
	/** Withhold notes and file excerpts that quote a read. */
	z.object({
		phase: z.literal("quotes"),
		table: z.int(),
		after: z.string(),
	}),
	/** Withhold lines of saved files that quote a read. */
	z.object({ phase: z.literal("files"), after: z.string() }),
	z.object({ phase: z.literal("end") }),
]);
type StepState = z.infer<typeof StepSchema>;

const LeftSchema = z.record(z.string(), z.int());
const StateSchema = z.union([
	StepSchema,
	/** Go over the same rows once more and count what still holds a figure. */
	z.object({ phase: z.literal("check"), at: StepSchema, left: LeftSchema }),
	z.object({ phase: z.literal("retry"), left: LeftSchema }),
	z.object({ phase: z.literal("finished"), left: LeftSchema }),
]);
export type WithholdingState = z.infer<typeof StateSchema>;

/** Where the clean-up job keeps its state. */
export const WITHHOLDING_CHECKPOINT = "billing-figure-withholding:pass-4";
const FIRST_PAGE = { createdAt: "", id: "" };
const FIRST_EVENTS_STATE = {
	phase: "events",
	conversation: "",
	store: 0,
	after: null,
} satisfies StepState;
// The earlier passes retained the read index and the originals in withheld_records.
export const FIRST_WITHHOLDING_STATE = FIRST_EVENTS_STATE;

const FIRST_QUOTES_STATE: StepState = {
	phase: "quotes",
	table: 0,
	after: "",
};

export function parseWithholdingState(value: string): WithholdingState {
	return StateSchema.parse(JSON.parse(value));
}

interface WithholdingStep<State> {
	next: State;
	/** Rows this step changed, or would change, by store and table. */
	counts: Record<string, number>;
}

/** The job's next step: withhold everything, then check that nothing is left. */
export async function runWithholdingJobStep(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	state: WithholdingState,
	now: Date,
): Promise<WithholdingStep<WithholdingState>> {
	if (state.phase === "finished") return { next: state, counts: {} };
	if (state.phase === "retry") state = FIRST_WITHHOLDING_STATE;
	if (state.phase === "end")
		return {
			next: { phase: "check", at: FIRST_EVENTS_STATE, left: {} },
			counts: {},
		};
	if (state.phase !== "check")
		return runWithholdingStep(context, state, { now, countOnly: false });
	const { next, counts } = await runWithholdingStep(context, state.at, {
		now,
		countOnly: true,
	});
	const left = { ...state.left };
	for (const [name, count] of Object.entries(counts))
		left[name] = (left[name] ?? 0) + count;
	return {
		next:
			next.phase === "end"
				? {
						phase: Object.values(left).every((count) => count === 0)
							? "finished"
							: "retry",
						left,
					}
				: { phase: "check", at: next, left },
		counts: {},
	};
}

async function runWithholdingStep(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	state: StepState,
	options: WithholdOptions,
): Promise<WithholdingStep<StepState>> {
	const { db } = context;
	const stores = eventStores(db);
	switch (state.phase) {
		case "find": {
			const store = stores[state.store];
			if (!store) return { next: FIRST_EVENTS_STATE, counts: {} };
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
					next: { ...FIRST_EVENTS_STATE, conversation: conversation.key },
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
					next: { phase: "skills", after: "" },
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
		case "skills": {
			const { counts, next } = await withholdSkillRuns(
				db,
				state.after,
				options,
			);
			if (next !== null)
				return { next: { phase: "skills", after: next }, counts };
			return {
				next: { phase: "runtime", conversation: "", after: "" },
				counts,
			};
		}
		case "runtime": {
			const conversation = await nextBillingConversation(
				db,
				state.conversation,
			);
			if (!conversation) return { next: FIRST_QUOTES_STATE, counts: {} };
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
			const { conversationRecords, ...counts } = await withholdInRuntime(
				context,
				conversation,
				replies,
				options.countOnly,
			);
			// The object reports its total each time: count it on the first page.
			if (!state.after)
				counts[
					options.countOnly
						? "agent_runtime:conversation"
						: "agent_runtime:conversation_totals"
				] = conversationRecords ?? 0;
			return {
				next: next
					? { ...state, after: next }
					: { phase: "runtime", conversation: conversation.key, after: "" },
				counts,
			};
		}
		case "quotes": {
			const table = QUOTING_TABLES[state.table];
			if (!table) return { next: { phase: "files", after: "" }, counts: {} };
			const { matched, open, next } = await withholdQuotedReads(
				db,
				table,
				state.after,
				options,
			);
			return {
				next:
					next === null
						? { ...state, table: state.table + 1, after: "" }
						: { ...state, after: next },
				counts: {
					[`core:${table.table}`]: matched,
					...(open ? { [`core:${table.table}:open`]: open } : {}),
				},
			};
		}
		case "files": {
			const files = await nextFileRevisions(db, state.after);
			const last = files.at(-1);
			if (!last) return { next: { phase: "end" }, counts: {} };
			const results = await Promise.all(
				files.map((file) => withholdFile(context, file, options)),
			);
			const count = (result: (typeof results)[number]) =>
				results.filter((item) => item === result).length;
			return {
				next: { phase: "files", after: last.id },
				counts: {
					"files:os_output_revisions": count("withheld"),
					"files:unreadable": count("unreadable"),
				},
			};
		}
		case "end":
			return { next: state, counts: {} };
	}
}

async function withholdInRuntime(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	conversation: BillingConversation,
	replies: { text: string; day: string }[],
	countOnly: boolean,
): Promise<Record<string, number>> {
	const tedi = await getTediById(context.db, conversation.tediId);
	// A deleted agent's objects are deleted with it.
	if (!tedi) return countOnly ? {} : { "agent_runtime:deleted_agents": 1 };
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
				countOnly,
			},
			timeoutMs: RUNTIME_TIMEOUT_MS,
		},
	);
	if (!("ok" in response) || !response.ok)
		throw new Error("Agent runtime did not withhold its saved figures", {
			cause: "ok" in response ? `HTTP ${response.status}` : response.failure,
		});
	const body = RuntimeCountsSchema.parse(response.json);
	return {
		conversationRecords: body.conversationRecords,
		"agent_runtime:parent_records": body.parentRecords,
		"agent_runtime:daily_logs": body.dailyLogs,
	};
}

/** Replaces the quoting lines of one saved revision, and points it there. */
async function withholdFile(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	file: FileRevision,
	options: WithholdOptions,
): Promise<"clean" | "withheld" | "unreadable"> {
	const { bodyR2Key, contentSha256, contentBytes } = file;
	const { R2_BUCKET: bucket } = context.env;
	if (!bodyR2Key || !contentSha256) return "unreadable";
	const saved = await hydrateOutputRevision(
		{
			...file,
			id: file.revisionId,
			content: "",
			contentBytes,
		} as unknown as OsOutputRevisionRow,
		bucket,
	).catch(() => null);
	// An index row can outlive a revision that was thinned out.
	if (!saved) return "unreadable";
	const content = withoutQuotedReads(saved.content);
	const runtime = context.env.WORKSPACE_RUNTIME as unknown as Pick<
		WorkspaceOutputRuntime,
		"outputQuery"
	>;
	const scope = {
		organizationId: file.organizationId,
		workspaceId: file.workspaceId,
	};
	const { revisionId } = file;
	if (options.countOnly || content === saved.content) {
		const stored = await runtime.outputQuery(scope, {
			op: "revision",
			revisionId,
		});
		if (
			!stored ||
			stored.bodyR2Key !== bodyR2Key ||
			stored.contentSha256 !== contentSha256
		)
			return "unreadable";
		return content === saved.content ? "clean" : "withheld";
	}
	const body = await storeOutputRevisionBody(
		bucket,
		file.organizationId,
		content,
	);
	await keepFileRevision(context.db, file, saved.content, options.now);
	const moved = await runtime.outputQuery(scope, {
		op: "rebody",
		revisionId,
		previousSha256: contentSha256,
		...body,
	});
	if (!moved) {
		// False too when an earlier attempt stopped before the index followed.
		const stored = await runtime.outputQuery(scope, {
			op: "revision",
			revisionId,
		});
		if (stored?.contentSha256 !== body.contentSha256) return "unreadable";
	}
	await readdressFileRevision(context.db, file, body);
	return "withheld";
}
