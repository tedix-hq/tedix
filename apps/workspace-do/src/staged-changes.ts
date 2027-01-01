/**
 * Staged changes: the pending layer of one conversation. In "Ask every time"
 * and "Ask for changes" a write a signed-in person's turn makes to a
 * workspace file or a Work Item is staged here instead of waiting on a card
 * (see `stagesCall` in `approval-modes.ts`). The agent's later reads in the
 * same conversation see the staged state; nobody else does, and nothing real
 * changes until the person accepts it on the conversation's review card.
 *
 * Each staged change is also an approval row that holds the exact call
 * accepting it runs (`outputs.revise` at the pinned base revision,
 * `outputs.create`, or the Work call as asked), so accepting goes through the
 * same gate, receipt and change ledger as any approved card.
 */
import { evaluateCall } from "@tedix/agent-governance/compliance";
import {
	type AccountabilityAdapter,
	CHANGE_RECORD_SCHEMA_VERSION,
	type ChangeRecord,
	type ComplianceAdapter,
} from "@tedix/agent-governance/types";
import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { refuseDisagreeingSheet } from "./call-failure";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { withDateFormulaFormats } from "@tedix/api-contract/utils/workbook-date-formulas";
import { suggestedBy, withOwnSuggestions } from "./document-suggestions";
import type {
	OutputDetail,
	OutputSummary,
	WorkItemDetail,
	WorkItemSummary,
	WorkspaceDataPort,
	WorkspaceRunPort,
} from "./data-port";
import {
	STAGED_OUTPUT_PREFIX,
	STAGED_WORK_PREFIX,
} from "./staged-change-schema";
import type {
	StagedChanges,
	StagedOutputState,
	StagedRow,
	StagedWorkState,
} from "./staged-change-store";

/** Said with every staged result, so the agent never reports it as done. */
export const STAGED_NOTE =
	"Staged, not applied: the person accepts or rejects this on the review card in this chat. Only this conversation sees it; never say it is done or saved.";

/** The same for a change that stands in the document as suggestions. */
export const SUGGESTED_NOTE =
	"Suggested, not applied: the document shows this as suggestions, and its text changes only when the person accepts them, on the review card in this chat or in the document. Your reads in this chat show the text with them. Never say it is done or saved.";

/** A write outside staging to something with a staged change in this chat. */
const STAGED_CONFLICT =
	"This has a staged change in this chat that the person has not accepted or rejected yet. Nothing was changed; the change waits until the staged one is accepted or discarded on the review card.";

/** One write a staged binding call made to the pending layer. */
type StagedWrite =
	| {
			op: "revise";
			outputId: string;
			/** The real revision the first staged edit read. */
			baseRevision: number;
			/** The revision this edit read. */
			readRevision: number;
			output: OutputDetail;
	  }
	| { op: "create"; outputId: string; output: OutputDetail };

/** Collects the writes of one binding call run against the pending layer. */
export interface StagedCapture {
	writes: StagedWrite[];
	taskResultVersion?: number;
}

function stagedOutput(row: StagedRow): OutputDetail {
	return (JSON.parse(row.state) as StagedOutputState).output;
}

function stagedWork(row: StagedRow): StagedWorkState {
	return JSON.parse(row.state) as StagedWorkState;
}

/** A staged Work Item as `work.list` shows it. */
export function stagedWorkSummary(row: StagedRow): WorkItemSummary {
	const { input, destination } = stagedWork(row);
	return {
		id: row.target_id,
		title: row.title,
		disposition: "staged",
		workKind: typeof input.workKind === "string" ? input.workKind : "other",
		priority: typeof input.priority === "string" ? input.priority : null,
		projectId: typeof input.projectId === "string" ? input.projectId : null,
		...(destination
			? { project: destination.project, assignee: destination.assignee }
			: {}),
		updatedAt: row.staged_at,
	};
}

/**
 * The conversation's view of the data port. Reads show its staged changes.
 * With `capture`, file writes go to the pending layer and nothing else may
 * write; without it, writes pass through, except to something with a
 * staged change waiting, which is refused rather than overwritten.
 */
export function stagedDataPort<P extends WorkspaceDataPort & WorkspaceRunPort>(
	port: P,
	staged: StagedChanges,
	conversationId: string,
	capture?: StagedCapture,
): P {
	const pendingOutput = (outputId: string) =>
		staged.pendingFor(conversationId, outputId, "output");
	/** An accepted staged create stands for the item it made. */
	const realId = (id: string) =>
		id.startsWith(STAGED_OUTPUT_PREFIX) || id.startsWith(STAGED_WORK_PREFIX)
			? (staged.creating(conversationId, id)?.result_id ?? id)
			: id;
	const getOutput: WorkspaceDataPort["getOutput"] = async (
		outputId,
		options,
	) => {
		const id = realId(outputId);
		const row = pendingOutput(id);
		const by = suggestedBy(row);
		if (by) {
			const output = await port.getOutput(id);
			return (
				output &&
				({
					...(await withOwnSuggestions(output, by)),
					staged: SUGGESTED_NOTE,
				} as OutputDetail)
			);
		}
		if (row)
			return { ...stagedOutput(row), staged: STAGED_NOTE } as OutputDetail;
		if (id.startsWith(STAGED_OUTPUT_PREFIX)) return null;
		return port.getOutput(id, options);
	};
	const overrides: Partial<WorkspaceDataPort & WorkspaceRunPort> = {
		getOutput,
		outputTitle: async (outputId) => {
			const id = realId(outputId);
			const row = pendingOutput(id);
			if (row) return stagedOutput(row).title;
			return id.startsWith(STAGED_OUTPUT_PREFIX) ? null : port.outputTitle(id);
		},
		listOutputs: async (options) => {
			const rows = staged
				.pending(conversationId)
				.filter((row) => row.kind === "output");
			const real = await port.listOutputs(options);
			const byId = new Map(rows.map((row) => [row.target_id, row]));
			const summary = (output: OutputDetail): OutputSummary => {
				const { content: _content, ...rest } = output;
				return { ...rest, staged: STAGED_NOTE } as OutputSummary;
			};
			const listed = real.map((item) => {
				const row = byId.get(item.id);
				if (suggestedBy(row))
					return { ...item, staged: SUGGESTED_NOTE } as OutputSummary;
				return row ? summary(stagedOutput(row)) : item;
			});
			const created = rows
				.filter((row) => row.creates === 1)
				.map((row) => stagedOutput(row))
				.filter(
					(output) =>
						(!options?.kind || output.kind === options.kind) &&
						(!options?.status || options.status === "active"),
				)
				.map(summary);
			return [...created, ...listed];
		},
		reviseOutput: async (input) => {
			const id = realId(input.outputId);
			if (!capture) {
				if (pendingOutput(id) || id.startsWith(STAGED_OUTPUT_PREFIX))
					throw new Error(STAGED_CONFLICT);
				return port.reviseOutput({ ...input, outputId: id });
			}
			const row = pendingOutput(id);
			const current = await getOutput(id);
			if (!current) throw new Error("Output not found or unavailable");
			if (current.revision !== input.expectedRevision)
				throw new Error(
					`revision_conflict: ${row ? "with your staged changes " : ""}the file is at revision ${current.revision}; read it again and edit that revision. Nothing was staged.`,
				);
			const canonical = canonicalizeOutputContent(
				OsOutputContentInputSchema.parse(input.content),
			);
			refuseDisagreeingSheet(canonical);
			const content = withDateFormulaFormats(canonical, current.content);
			const output: OutputDetail = {
				...current,
				content,
				kind: input.content.kind as OutputDetail["kind"],
				revision: current.revision + 1,
				revisionId: null,
				updatedAt: new Date().toISOString(),
			};
			delete (output as { staged?: unknown }).staged;
			capture.writes.push(
				row?.creates === 1
					? { op: "create", outputId: id, output }
					: {
							op: "revise",
							outputId: id,
							baseRevision: row?.base_revision ?? current.revision,
							readRevision: current.revision,
							output,
						},
			);
			return { ...output, staged: STAGED_NOTE } as OutputDetail;
		},
		createOutput: async (input) => {
			if (!capture) return port.createOutput(input);
			const canonical = canonicalizeOutputContent(
				OsOutputContentInputSchema.parse(input.content),
			);
			refuseDisagreeingSheet(canonical);
			const content = withDateFormulaFormats(canonical);
			const output: OutputDetail = {
				id: `${STAGED_OUTPUT_PREFIX}${crypto.randomUUID()}`,
				kind: input.content.kind as OutputDetail["kind"],
				title: input.title,
				status: "active",
				revision: 1,
				revisionId: null,
				updatedAt: new Date().toISOString(),
				folderPath: null,
				pinned: false,
				content,
			};
			capture.writes.push({ op: "create", outputId: output.id, output });
			return { ...output, staged: STAGED_NOTE } as OutputDetail;
		},
		readableFileTitles: async (reads) => {
			const ids =
				reads && typeof reads === "object" ? Object.values(reads) : [];
			if (
				ids.some(
					(id) => typeof id === "string" && id.startsWith(STAGED_OUTPUT_PREFIX),
				)
			)
				throw new Error(
					"That file is staged in this chat and not saved yet, so an app cannot read it. The person must accept it on the review card first.",
				);
			return port.readableFileTitles(reads);
		},
		getWork: async (workItemId) => {
			const id = realId(workItemId);
			const created = staged.creating(conversationId, id);
			if (created && created.status === "pending") {
				const input = stagedWork(created).input;
				return {
					...stagedWorkSummary(created),
					description:
						typeof input.description === "string" ? input.description : null,
					staged: STAGED_NOTE,
				} as unknown as WorkItemDetail;
			}
			if (id.startsWith(STAGED_WORK_PREFIX))
				throw new Error(
					"This Work Item was staged in this chat and is not filed: it was rejected or expired.",
				);
			const detail = await port.getWork(id);
			const waiting = staged
				.pending(conversationId)
				.filter((row) => row.kind === "work" && row.target_id === id);
			return waiting.length
				? ({
						...detail,
						stagedChanges: waiting.map((row) => ({
							change: row.title,
							note: STAGED_NOTE,
						})),
					} as WorkItemDetail)
				: detail;
		},
		listWork: async (options) => {
			const real = await port.listWork(options);
			const created = staged
				.pending(conversationId)
				.filter((row) => row.kind === "work" && row.creates === 1)
				.map(stagedWorkSummary);
			return [...created, ...real];
		},
		commentOnWork: async (input) => {
			const id = realId(input.workItemId);
			if (id.startsWith(STAGED_WORK_PREFIX)) throw new Error(STAGED_CONFLICT);
			return port.commentOnWork({ ...input, workItemId: id });
		},
		acceptWork: async (input) => {
			const id = realId(input.workItemId);
			if (id.startsWith(STAGED_WORK_PREFIX)) throw new Error(STAGED_CONFLICT);
			return port.acceptWork({ ...input, workItemId: id });
		},
	};
	if (capture) {
		// Only the file writes above stage; nothing else may write from here.
		for (const name of ["createWork", "commentOnWork", "acceptWork"] as const)
			overrides[name] = () => {
				throw new Error("Only file writes stage this way");
			};
	}
	return new Proxy(port, {
		get(target, property, receiver) {
			if (typeof property === "string" && Object.hasOwn(overrides, property))
				return overrides[property as keyof typeof overrides];
			const value = Reflect.get(target, property, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/**
 * The gate for a binding call run against the pending layer: file writes
 * pass, since they only reach the layer; everything else is refused.
 */
export const stagingCompliance: ComplianceAdapter = {
	check: async (call) =>
		call.resource === "output"
			? evaluateCall({
					riskTier: call.riskTier,
					blastRadius: call.blastRadius,
					approval: "not_required",
				})
			: {
					verdict: "deny",
					gate: "annotation_assertion",
					reason: "not_stageable",
					riskTier: call.riskTier ?? "unclassified",
					blastRadius: call.blastRadius ?? "unclassified",
				},
	record: async () => {},
};

/**
 * Staged writes change nothing real, so they leave no change record; the
 * held call's record and the accepted call's record are the trail.
 */
export const stagingAccountability: AccountabilityAdapter = {
	append: async (input) =>
		({
			schemaVersion: CHANGE_RECORD_SCHEMA_VERSION,
			...input,
			id: crypto.randomUUID(),
			recordedAt: new Date().toISOString(),
			sequence: 0,
		}) as ChangeRecord,
	list: async () => [],
	get: async () => null,
	export: async () => ({ exportedAt: new Date().toISOString(), records: [] }),
};
