/**
 * Local fixture handlers: a tedi's core memory, its notes, versions and
 * review receipts. State lives for the dev server's lifetime.
 */

import type { TediCoreMemorySectionKey } from "@tedix/api-contract/schemas/tedi-memory";
import { RpcError, T0, T2, T5 } from "./core";

// Copied from the contract module, which the dev server's Node loader cannot
// import (its relative imports carry no file extension).
const TEDI_CORE_MEMORY_LIMIT = 6000;
const TEDI_CORE_MEMORY_SECTIONS: {
	key: TediCoreMemorySectionKey;
	title: string;
}[] = [
	{ key: "people", title: "How this person and team work" },
	{ key: "project", title: "This project" },
	{ key: "lessons", title: "What worked and what did not" },
	{ key: "open_threads", title: "Open threads" },
];

type Author = { type: "user" | "tedi" | "reflection"; id: string };
type Version = {
	version: number;
	text: Record<TediCoreMemorySectionKey, string>;
	changedBy: Author;
	change: string;
	createdAt: string;
	review: "pending" | "approved" | "rejected";
	reviewedBy?: string;
	reviewedAt?: string;
};

const NOTES = [
	{
		name: "close-checklist",
		description: "Month-end close steps",
		content:
			"1. Reconcile the ledger.\n2. Post accruals.\n3. Send the summary to finance.",
	},
];

export const localTediMemories = new Map<string, Version[]>();
const memories = localTediMemories;

function history(tediId: string): Version[] {
	let versions = memories.get(tediId);
	if (!versions) {
		const base = {
			people: "Prefers short written updates over meetings.",
			project: "",
			lessons: "",
			open_threads: "",
		};
		versions = [
			{
				version: 1,
				text: base,
				changedBy: { type: "user", id: "dev-operator" },
				change: 'Replaced "How this person and team work"',
				createdAt: T0,
				review: "approved",
				reviewedBy: "dev-operator",
				reviewedAt: T0,
			},
			{
				version: 2,
				text: { ...base, project: "Weekly revenue summary for finance." },
				changedBy: { type: "tedi", id: tediId },
				change: 'Replaced "This project"',
				createdAt: T2,
				review: "approved",
				reviewedBy: "dev-operator",
				reviewedAt: T2,
			},
			{
				version: 3,
				text: {
					...base,
					project: "Weekly revenue summary for finance.",
					lessons: "Check the ledger export date before publishing.",
				},
				changedBy: { type: "reflection", id: tediId },
				change: 'Added to "What worked and what did not"',
				createdAt: T5,
				review: "pending",
			},
		];
		memories.set(tediId, versions);
	}
	return versions;
}

function sections(text: Version["text"]) {
	return TEDI_CORE_MEMORY_SECTIONS.map((section) => ({
		key: section.key,
		title: section.title,
		text: text[section.key],
	}));
}

const used = (text: Version["text"]) => Object.values(text).join("").length;

function view(tediId: string) {
	const current = history(tediId).at(-1)!;
	return {
		tediId,
		version: current.version,
		sections: sections(current.text),
		usedChars: used(current.text),
		limitChars: TEDI_CORE_MEMORY_LIMIT,
		updatedAt: current.createdAt,
		notes: NOTES.map(({ name, description }) => ({ name, description })),
	};
}

function append(tediId: string, text: Version["text"], change: string) {
	const versions = history(tediId);
	versions.push({
		version: versions.at(-1)!.version + 1,
		text,
		changedBy: { type: "user", id: "dev-operator" },
		change,
		createdAt: new Date().toISOString(),
		review: "pending",
	});
}

const receipt = (version: Version) => ({
	revisionId: `rev-${version.version}`,
	revision: version.version,
	hash: `local-${version.version}`,
	writtenAt: version.createdAt,
	review: version.review,
	...(version.reviewedBy
		? { reviewedBy: version.reviewedBy, reviewedAt: version.reviewedAt }
		: {}),
	provenance: {},
});

export const tediMemoryHandlers: Record<string, (input: never) => unknown> = {
	"tediMemory/readCore": (input: { tediId: string }) => view(input.tediId),
	"tediMemory/editCore": (input: {
		tediId: string;
		section: TediCoreMemorySectionKey;
		mode: "replace" | "append";
		text: string;
	}) => {
		const current = history(input.tediId).at(-1)!.text;
		const nextText =
			input.mode === "append"
				? [current[input.section], input.text].filter(Boolean).join("\n")
				: input.text;
		if (/(api[_-]?key|password|token)\s*[:=]/i.test(nextText))
			return {
				status: "refused",
				reason:
					"This looks like it holds a password, key or token. Memory never keeps secrets; nothing was changed.",
				memory: view(input.tediId),
			};
		if (nextText === current[input.section])
			return { status: "unchanged", memory: view(input.tediId) };
		const next = { ...current, [input.section]: nextText };
		const total = used(next);
		if (total > TEDI_CORE_MEMORY_LIMIT)
			return {
				status: "refused",
				reason: `Core memory holds at most ${TEDI_CORE_MEMORY_LIMIT} characters across all sections and this edit would make it ${total}. Nothing was changed.`,
				memory: view(input.tediId),
			};
		const title = TEDI_CORE_MEMORY_SECTIONS.find(
			(section) => section.key === input.section,
		)!.title;
		append(
			input.tediId,
			next,
			`${input.mode === "append" ? "Added to" : "Replaced"} "${title}"`,
		);
		return { status: "saved", memory: view(input.tediId) };
	},
	"tediMemory/readNote": (input: { tediId: string; name: string }) => {
		const note = NOTES.find((row) => row.name === input.name);
		if (!note) throw new RpcError("NOT_FOUND", "No note with that name");
		return { ...note, version: 1, updatedAt: T2 };
	},
	"tediMemory/listCoreVersions": (input: {
		tediId: string;
		limit?: number;
	}) => ({
		versions: [...history(input.tediId)]
			.reverse()
			.slice(0, input.limit ?? 20)
			.map((version) => ({
				version: version.version,
				sections: sections(version.text),
				usedChars: used(version.text),
				changedBy: version.changedBy,
				change: version.change,
				createdAt: version.createdAt,
			})),
	}),
	"tediMemory/restoreCoreVersion": (input: {
		tediId: string;
		version: number;
	}) => {
		const target = history(input.tediId).find(
			(row) => row.version === input.version,
		);
		if (!target) throw new RpcError("NOT_FOUND", "That version is not kept");
		append(
			input.tediId,
			{ ...target.text },
			`Restored version ${target.version}`,
		);
		return view(input.tediId);
	},
	"tediMemory/listRevisions": (input: { tediId: string }) => ({
		revisions: [...history(input.tediId)].reverse().map(receipt),
	}),
	"tediMemory/reviewRevision": (input: {
		tediId: string;
		revisionId: string;
		decision: "approve" | "reject";
	}) => {
		const target = history(input.tediId).find(
			(row) => `rev-${row.version}` === input.revisionId,
		);
		if (!target)
			throw new RpcError(
				"NOT_FOUND",
				`Unknown memory revision ${input.revisionId}`,
			);
		if (target.review !== "pending")
			throw new RpcError(
				"CONFLICT",
				`Revision ${input.revisionId} was already ${target.review}`,
			);
		target.review = input.decision === "approve" ? "approved" : "rejected";
		target.reviewedBy = "dev-operator";
		target.reviewedAt = new Date().toISOString();
		return receipt(target);
	},
};
