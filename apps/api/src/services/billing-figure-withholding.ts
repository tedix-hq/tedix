/**
 * One-time clean-up of billing figures in saved agent runs (Work 053c8403).
 * Each step does one bounded page; the state between steps is a cursor, so a
 * cut-off run continues where it stopped. The same steps in `countOnly` mode
 * report how many saved answers are left.
 */
import type { DbClient } from "@tedix/db/client";
import {
	CHANGED_TABLES,
	cleanupGroups,
	compareOriginals,
	countUnkeptRows,
	countWithoutOriginal,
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
	withholdSkillFiles,
	withholdSkillRuns,
	type EventStore,
	type BillingConversation,
	type FileRevision,
	type WithholdOptions,
} from "@tedix/db/queries/billing-figure-withholding";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import type { WorkspaceOutputRuntime } from "@tedix/db/queries/durable-sqlite/output-rpc";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import {
	wasWithheld,
	withoutQuotedReads,
} from "@tedix/api-contract/utils/withheld-billing";
import * as z from "zod";
import type { BaseContext } from "../rpc/orpc";
import {
	hydrateOutputRevision,
	storeOutputRevisionBody,
} from "./os-output-revision-body-store";
import { agentAdminFetch } from "../rpc/routers/tedis/runtime-admin";
import { requireWorkspaceRuntime } from "./workspace-runtime";

const RUNTIME_TIMEOUT_MS = 25_000;
const UnfinishedSchema = z.object({ unfinished: z.literal(true) });
const RuntimeCountsSchema = z.object({
	conversationRecords: z.int().nonnegative(),
	parentRecords: z.int().nonnegative(),
	dailyLogs: z.int().nonnegative(),
	reusedObjects: z.int().nonnegative(),
	/** Kept originals compared with what readers see; see `compareOriginals`. */
	kept: z.record(z.string(), z.int()).default({}),
});

const CursorSchema = z.object({ createdAt: z.string(), id: z.string() });

const StepSchema = z.discriminatedUnion("phase", [
	/** Find the runs that read figures, in every store at once. */
	z.object({
		phase: z.literal("find"),
		/** Where each store is; one that is left out is done. */
		stores: z
			.record(
				z.string(),
				z.object({
					kind: z.enum(["tool.started", "tool.completed"]),
					after: CursorSchema,
				}),
			)
			.nullable(),
	}),
	/** Withhold their conversations' events, in every store at once. */
	z.object({
		phase: z.literal("events"),
		conversation: z.string(),
		stores: z.record(z.string(), CursorSchema.nullable()).nullable(),
	}),
	/** Withhold what those runs wrote elsewhere. */
	z.object({ phase: z.literal("runs"), after: z.string() }),
	/** Withhold results of skill runs whose code used a billing read. */
	z.object({ phase: z.literal("skills"), after: z.string() }),
	/** Withhold quoted reads in the files of any skill run, in every store. */
	z.object({
		phase: z.literal("skillFiles"),
		stores: z.record(z.string(), z.string()).nullable(),
	}),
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
	/** Look for rows that lost figures without an original. */
	z.object({
		phase: z.literal("unkept"),
		table: z.int(),
		after: z.string(),
	}),
	/** Compare every kept original with the row readers see now. */
	z.object({ phase: z.literal("originals"), after: z.string() }),
	z.object({ phase: z.literal("end") }),
]);
type StepState = z.infer<typeof StepSchema>;

const CountsSchema = z.record(z.string(), z.int());
/** `left`: still to withhold. `kept`: the comparison with the originals. */
const TotalsSchema = z.object({ left: CountsSchema, kept: CountsSchema });
const ScopeSchema = z.object({
	/**
	 * Go over chats that read figures, and what their runs wrote, and no other
	 * store: over these chats, by their key, or over all of them.
	 */
	only: z.union([z.literal("chats"), z.array(z.string())]).optional(),
	/**
	 * Chats in which a check found something left, or null once it found
	 * something elsewhere, so that the next pass has to go over every store.
	 */
	found: z.array(z.string()).nullable().optional(),
});
type Scope = z.infer<typeof ScopeSchema>;
const StateSchema = z.intersection(
	ScopeSchema,
	z.union([
		StepSchema,
		/** Go over the same rows once more and count what still holds a figure. */
		TotalsSchema.extend({ phase: z.literal("check"), at: StepSchema }),
		TotalsSchema.extend({ phase: z.literal("retry") }),
		TotalsSchema.extend({ phase: z.literal("finished") }),
	]),
);
export type WithholdingState = z.infer<typeof StateSchema>;

/** Where the clean-up job keeps its state. */
export const WITHHOLDING_CHECKPOINT = "billing-figure-withholding:pass-7";
const FIRST_EVENTS_STATE = {
	phase: "events",
	conversation: "",
	stores: null,
} satisfies StepState;
/**
 * Starts with the check of the chats. The pass before went over every store,
 * and its check found something left in chats only: they are in use, and it
 * took every later amount in them for a figure. See `REPEATS_UNTIL`.
 */
export const FIRST_WITHHOLDING_STATE: WithholdingState = {
	phase: "check",
	at: FIRST_EVENTS_STATE,
	left: {},
	kept: {},
	only: "chats",
};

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
	/** What a check found out about the kept originals. */
	kept?: Record<string, number>;
	/** The chat this step went over. */
	chat?: string;
}

function sum(
	total: Record<string, number>,
	counts: Record<string, number> = {},
): Record<string, number> {
	const next = { ...total };
	for (const [name, count] of Object.entries(counts))
		next[name] = (next[name] ?? 0) + count;
	return next;
}

/** The job's next step: withhold everything, then check that nothing is left. */
export async function runWithholdingJobStep(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	state: WithholdingState,
	now: Date,
): Promise<WithholdingStep<WithholdingState>> {
	if (state.phase === "finished") return { next: state, counts: {} };
	if (state.phase === "retry")
		state = state.found
			? { ...FIRST_EVENTS_STATE, only: state.found }
			: { phase: "find", stores: null };
	const scope = state.only ? { only: state.only } : {};
	if (state.phase === "end")
		return {
			next: {
				...scope,
				phase: "check",
				at: FIRST_EVENTS_STATE,
				left: {},
				kept: {},
			},
			counts: {},
		};
	if (state.phase !== "check") {
		const step = await runWithholdingStep(context, state, {
			...scope,
			now,
			countOnly: false,
		});
		return { ...step, next: { ...scope, ...step.next } };
	}
	const step = await runWithholdingStep(context, state.at, {
		...scope,
		now,
		countOnly: true,
	});
	const left = sum(state.left, step.counts);
	const kept = sum(state.kept, step.kept);
	let found = state.found === undefined ? [] : state.found;
	if (Object.values(step.counts).some((count) => count > 0))
		found = found && step.chat ? [...new Set([...found, step.chat])] : null;
	if (step.next.phase !== "end")
		return {
			next: { ...scope, phase: "check", at: step.next, left, kept, found },
			counts: {},
		};
	const done = Object.values(left).every((count) => count === 0);
	return {
		next: { phase: done ? "finished" : "retry", left, kept, found },
		counts: {},
	};
}

/** Runs a step in each store that still has pages; the rest are done. */
async function inEachStore<At, Page>(
	stores: EventStore[],
	open: Record<string, At>,
	read: (store: EventStore, at: At) => Promise<Page>,
	nextOf: (page: Page, at: At) => At | undefined,
): Promise<{ pages: [string, Page][]; rest: Record<string, At> }> {
	const pages = await Promise.all(
		stores.flatMap((store) =>
			store.name in open
				? [
						read(store, open[store.name]!).then(
							(page) => [store.name, page] as [string, Page],
						),
					]
				: [],
		),
	);
	const rest: Record<string, At> = {};
	for (const [name, page] of pages) {
		const next = nextOf(page, open[name]!);
		if (next !== undefined) rest[name] = next;
	}
	return { pages, rest };
}

/** A check goes on with the kept originals. */
const afterStores = ({ countOnly }: WithholdOptions): StepState =>
	countOnly ? { phase: "unkept", table: 0, after: "" } : { phase: "end" };

async function runWithholdingStep(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	state: StepState,
	options: WithholdOptions & Pick<Scope, "only">,
): Promise<WithholdingStep<StepState>> {
	const { db } = context;
	const chats = Array.isArray(options.only) ? options.only : null;
	const stores = eventStores(db);
	switch (state.phase) {
		case "find": {
			const open =
				state.stores ??
				Object.fromEntries(
					stores.map(({ name }) => [
						name,
						{
							kind: "tool.started" as const,
							after: { createdAt: "", id: "" },
						},
					]),
				);
			const { pages, rest } = await inEachStore(
				stores,
				open,
				(store, at) =>
					recordBillingReads(db, store, at.kind, at.after, options.now),
				({ next }, at) =>
					next
						? { ...at, after: next }
						: at.kind === "tool.started"
							? {
									kind: "tool.completed" as const,
									after: { createdAt: "", id: "" },
								}
							: undefined,
			);
			return {
				next: Object.keys(rest).length
					? { phase: "find", stores: rest }
					: FIRST_EVENTS_STATE,
				counts: Object.fromEntries(
					pages.map(([name, { found }]) => [`${name}:reads`, found]),
				),
			};
		}
		case "events": {
			const conversation = await nextBillingConversation(
				db,
				state.conversation,
				chats,
			);
			if (!conversation)
				return { next: { phase: "runs", after: "" }, counts: {} };
			const { pages, rest } = await inEachStore(
				stores,
				state.stores ??
					Object.fromEntries(stores.map(({ name }) => [name, null])),
				(store, after) =>
					withholdConversationEvents(db, store, conversation, after, options),
				({ next }) => next ?? undefined,
			);
			const byTable = (count: (page: (typeof pages)[number][1]) => number) =>
				Object.fromEntries(
					pages.map(([name, page]) => [
						`${name}:tedi_runtime_events`,
						count(page),
					]),
				);
			return {
				next: Object.keys(rest).length
					? { ...state, stores: rest }
					: { ...FIRST_EVENTS_STATE, conversation: conversation.key },
				chat: conversation.key,
				counts: byTable(({ matched }) => matched),
				kept: sum(
					{},
					Object.fromEntries(
						Object.entries(byTable(({ missing }) => missing)).map(
							([name, count]) => [`${name}:missing`, count],
						),
					),
				),
			};
		}
		case "runs": {
			const runs = await nextFigureRuns(db, state.after);
			const last = runs.at(-1);
			if (!last)
				return {
					next: options.only
						? { phase: "runtime", conversation: "", after: "" }
						: { phase: "skills", after: "" },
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
			return { next: { phase: "skillFiles", stores: null }, counts };
		}
		case "skillFiles": {
			const { SKILL_ARTIFACTS: bucket } = context.env;
			const { pages, rest } = await inEachStore(
				stores,
				state.stores ??
					Object.fromEntries(stores.map(({ name }) => [name, ""])),
				(store, after) =>
					withholdSkillFiles(
						db,
						store,
						after,
						async (key) => (await (await bucket.get(key))?.text()) ?? null,
						options,
					),
				({ next }) => next ?? undefined,
			);
			return {
				next: Object.keys(rest).length
					? { phase: "skillFiles", stores: rest }
					: { phase: "runtime", conversation: "", after: "" },
				counts: Object.fromEntries(
					pages.map(([name, { matched }]) => [
						`${name}:skill_run_artifacts`,
						matched,
					]),
				),
			};
		}
		case "runtime": {
			const conversation = await nextBillingConversation(
				db,
				state.conversation,
				chats,
			);
			if (!conversation)
				return {
					next: options.only ? afterStores(options) : FIRST_QUOTES_STATE,
					counts: {},
				};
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
			const result = await withholdInRuntime(
				context,
				conversation,
				replies,
				options.countOnly,
			);
			// A long chat goes on where it stopped, with the same request.
			if (!result) return { next: state, counts: {} };
			const {
				counts: { conversationRecords, ...counts },
				kept,
			} = result;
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
				chat: conversation.key,
				counts,
				kept: state.after ? {} : kept,
			};
		}
		case "quotes": {
			const table = QUOTING_TABLES[state.table];
			if (!table) return { next: { phase: "files", after: "" }, counts: {} };
			const { matched, next } = await withholdQuotedReads(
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
				counts: { [`core:${table.table}`]: matched },
			};
		}
		case "files": {
			const files = await nextFileRevisions(db, state.after);
			const last = files.at(-1);
			if (!last) return { next: afterStores(options), counts: {} };
			const results = await Promise.all(
				files.map((file) => withholdFile(context, file, options)),
			);
			const count = (result: FileResult) =>
				results.filter((item) => item === result).length;
			return {
				next: { phase: "files", after: last.id },
				counts: {
					"files:os_output_revisions": count("withheld"),
					"files:unreadable": count("unreadable"),
				},
				kept: {
					"files:os_output_revisions:missing": count("unkept"),
					"files:os_output_revisions:deleted": count("deleted"),
				},
			};
		}
		case "unkept": {
			const table = CHANGED_TABLES[state.table];
			if (!table)
				return { next: { phase: "originals", after: "" }, counts: {} };
			const { missing, next } = await countUnkeptRows(db, table, state.after);
			return {
				next:
					next === null
						? { phase: "unkept", table: state.table + 1, after: "" }
						: { ...state, after: next },
				counts: {},
				kept: { [`core:${table.table}:missing`]: missing },
			};
		}
		case "originals": {
			const { counts: kept, next } = await compareOriginals(db, state.after);
			return {
				next: next === null ? { phase: "end" } : { ...state, after: next },
				counts: {},
				kept,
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
): Promise<{
	counts: Record<string, number>;
	kept: Record<string, number>;
} | null> {
	const tedi = await getTediById(context.db, conversation.tediId);
	// A deleted agent's objects are deleted with it.
	if (!tedi)
		return {
			counts: countOnly ? {} : { "agent_runtime:deleted_agents": 1 },
			kept: {},
		};
	const response = await agentAdminFetch(
		context as BaseContext,
		tedi,
		"/__internal/withhold-billing-figures",
		{
			method: "POST",
			body: {
				agentName: tedi.isolateAgentId ?? tedi.slug,
				tediId: tedi.id,
				conversationId: conversation.conversationId,
				since: conversation.since,
				figuresSince: conversation.figuresSince,
				replies,
				countOnly,
			},
			timeoutMs: RUNTIME_TIMEOUT_MS,
		},
	);
	if (!("ok" in response) || !response.ok) {
		console.error(
			JSON.stringify({
				event: "billing_figures.runtime_failed",
				tediId: tedi.id,
				status: "ok" in response ? response.status : response.failure,
			}),
		);
		throw new Error("Agent runtime did not withhold its saved figures");
	}
	if (UnfinishedSchema.safeParse(response.json).success) return null;
	const body = RuntimeCountsSchema.parse(response.json);
	return {
		counts: {
			conversationRecords: body.conversationRecords,
			"agent_runtime:parent_records": body.parentRecords,
			"agent_runtime:daily_logs": body.dailyLogs,
			...(!countOnly && { "agent_runtime:reused_objects": body.reusedObjects }),
		},
		kept: Object.fromEntries(
			Object.entries(body.kept).map(([name, count]) => [
				`agent_runtime:${name}`,
				count,
			]),
		),
	};
}

/**
 * `deleted`: no body is stored any more, so nobody can read it. `unkept`: its
 * lines were replaced, and the original is not in `withheld_records`.
 */
type FileResult = "clean" | "withheld" | "unreadable" | "deleted" | "unkept";

/** Replaces the quoting lines of one saved revision, and points it there. */
async function withholdFile(
	context: Pick<BaseContext, "env"> & { db: DbClient },
	file: FileRevision,
	options: WithholdOptions,
): Promise<FileResult> {
	const { R2_BUCKET: bucket } = context.env;
	const { revisionId } = file;
	const runtime = requireWorkspaceRuntime(context.env);
	const scope = {
		organizationId: file.organizationId,
		workspaceId: file.workspaceId,
	};
	// What the workspace stores is what readers get; the index can lag behind.
	const stored = await runtime.outputQuery(scope, {
		op: "revision",
		revisionId,
	});
	if (!stored?.bodyR2Key || !stored.contentSha256) return "deleted";
	const saved = await hydrateOutputRevision(stored, bucket).catch(() => null);
	if (!saved)
		return (await bucket.head(stored.bodyR2Key)) ? "unreadable" : "deleted";
	const content = withoutQuotedReads(withoutQuotedAnswers(saved.content));
	if (content === saved.content) {
		if (!options.countOnly && stored.contentSha256 !== file.contentSha256)
			await readdressFileRevision(context.db, file, {
				bodyR2Key: stored.bodyR2Key,
				contentSha256: stored.contentSha256,
				contentBytes: stored.contentBytes ?? 0,
			});
		return options.countOnly &&
			wasWithheld(content, file.createdAt) &&
			(await countWithoutOriginal(context.db, "files:os_output_revisions", [
				file.id,
			]))
			? "unkept"
			: "clean";
	}
	if (options.countOnly) return "withheld";
	const body = await storeOutputRevisionBody(
		bucket,
		file.organizationId,
		content,
	);
	await keepFileRevision(
		context.db,
		{
			...file,
			bodyR2Key: stored.bodyR2Key,
			contentSha256: stored.contentSha256,
			contentBytes: stored.contentBytes,
		},
		saved.content,
		options.now,
	);
	const moved = await runtime.outputQuery(scope, {
		op: "rebody",
		revisionId,
		previousSha256: stored.contentSha256,
		...body,
	});
	// Someone saved over it in between: the next pass reads it again.
	if (!moved) return "unreadable";
	await readdressFileRevision(context.db, file, body);
	return "withheld";
}
