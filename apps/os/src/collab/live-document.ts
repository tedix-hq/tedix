import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { asRecord } from "@tedix/api-contract/utils/is-record";

/** Steps one tab made, or one file saved outside brought in, at one version. */
export interface LiveSteps {
	/** The version they were made on; each step then counts one. */
	version: number;
	/** `k` names a step for good, so one sent twice is applied once. */
	steps: { k: string; s: Record<string, JsonValue> }[];
}

/** One saved revision of a document. */
export interface LiveSavedFile {
	revision: number;
	revisionId: string | null;
	nodes: OsRichTextNode[];
	/** The tab shows suggested changes, so `nodes` has them all. */
	suggestions?: true;
}

/** The room's copy, as a tab gets it when it opens the file. */
export interface LiveView {
	/** Changes when the room starts a new copy, whose versions start again. */
	epoch: string;
	version: number;
	/** The newest saved revision this copy holds. */
	revision: number;
	revisionId: string | null;
	/** The version up to which everything is in the saved file. */
	savedVersion: number;
	/** A save from another room, for a draft whose reply never arrived. */
	otherSave?: { revision: number; seq: number };
	/** What a returning tab missed, or else the whole copy. */
	rows?: LiveSteps[];
	nodes?: OsRichTextNode[];
	/**
	 * For a tab coming from another copy, beside `nodes`: where this copy
	 * started and the named steps since, so it can tell which of its own it has.
	 */
	since?: { version: number; nodes: OsRichTextNode[]; rows: LiveSteps[] };
	/** Who this tab is to the others, as its suggestions say. */
	you?: LivePerson;
}

export interface LivePerson {
	by: string;
	name: string;
}

export const LIVE_MAX_STEPS = 500;

const count = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;

export function liveNodes(value: unknown): OsRichTextNode[] | null {
	return Array.isArray(value) &&
		value.every((node) => typeof asRecord(node)?.type === "string")
		? (value as OsRichTextNode[])
		: null;
}

export function parseLiveSteps(value: unknown): LiveSteps | null {
	const input = asRecord(value);
	return input &&
		count(input.version) &&
		Array.isArray(input.steps) &&
		input.steps.length > 0 &&
		input.steps.every((item) => {
			const step = asRecord(item);
			return (
				typeof step?.k === "string" &&
				/^[0-9a-f:-]{1,40}$/.test(step.k) &&
				typeof asRecord(step.s)?.stepType === "string"
			);
		})
		? {
				version: input.version,
				steps: input.steps.map(({ k, s }) => ({ k, s })),
			}
		: null;
}

export function parseLiveSavedFile(value: unknown): LiveSavedFile | null {
	const input = asRecord(value);
	const nodes = liveNodes(input?.nodes);
	return input &&
		nodes &&
		count(input.revision) &&
		(input.revisionId === null || typeof input.revisionId === "string")
		? {
				revision: input.revision,
				revisionId: input.revisionId as string | null,
				nodes,
				...(input.suggestions === true ? { suggestions: true } : {}),
			}
		: null;
}

function parseSince(value: unknown): LiveView["since"] | null {
	const input = asRecord(value);
	const nodes = liveNodes(input?.nodes);
	const rows = Array.isArray(input?.rows)
		? input.rows.map(parseLiveSteps)
		: null;
	return input && nodes && count(input.version) && rows?.every((row) => !!row)
		? { version: input.version, nodes, rows: rows as LiveSteps[] }
		: null;
}

export function parseLiveView(value: unknown): LiveView | null {
	const input = asRecord(value);
	if (
		!input ||
		typeof input.epoch !== "string" ||
		!count(input.version) ||
		!count(input.revision) ||
		!count(input.savedVersion) ||
		(input.revisionId !== null && typeof input.revisionId !== "string")
	)
		return null;
	const rows = Array.isArray(input.rows)
		? input.rows.map(parseLiveSteps)
		: null;
	const nodes = liveNodes(input.nodes);
	if (rows ? rows.some((row) => !row) : !nodes) return null;
	const since = input.since === undefined ? null : parseSince(input.since);
	if (input.since !== undefined && !since) return null;
	const you = asRecord(input.you);
	const other = asRecord(input.otherSave);
	return {
		epoch: input.epoch,
		version: input.version,
		revision: input.revision,
		revisionId: input.revisionId as string | null,
		savedVersion: input.savedVersion,
		...(other && count(other.revision) && count(other.seq)
			? { otherSave: { revision: other.revision, seq: other.seq } }
			: {}),
		...(rows ? { rows: rows as LiveSteps[] } : { nodes: nodes! }),
		...(since ? { since } : {}),
		...(typeof you?.by === "string" && typeof you.name === "string"
			? { you: { by: you.by, name: you.name } }
			: {}),
	};
}
