// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import type {
	StateAppliedEditResult,
	StateApplyEditsResult,
	StateApplyEditsOptions,
	StateDirent,
	StateEditInstruction,
	StateEditPlan,
	StateEntryType,
	StatePlannedEdit,
	StateStat,
} from "./backend";
import { StateBatchOperationError } from "./backend";
import { replaceTextContent, rollbackSnapshots } from "./search-replace";
import { diffContent } from "./text-diff";

export {
	collectFileReplaceResults,
	collectFileSearchResults,
	decodeText,
	encodeText,
	replaceTextContent,
	searchTextContent,
} from "./search-replace";
export { diffContent } from "./text-diff";

export function stateDirent(name: string, type: StateEntryType): StateDirent {
	return { name, type };
}

export function toStateStat(input: {
	type: StateEntryType;
	size: number;
	mtime: Date;
	mode?: number;
}): StateStat {
	return {
		type: input.type,
		size: input.size,
		mtime: input.mtime,
		mode: input.mode,
	};
}

export function parseJsonFileContent(content: string, path: string): unknown {
	try {
		return JSON.parse(content) as unknown;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid JSON in ${path}: ${message}`);
	}
}

export function stringifyJsonFileContent(
	value: unknown,
	path: string,
	spaces = 2,
): string {
	const serialized = JSON.stringify(value, null, spaces);
	if (serialized === undefined) {
		throw new Error(`Unable to serialize JSON for ${path}`);
	}
	return serialized + "\n";
}

export async function applyTextEdits(
	edits: { path: string; content: string }[],
	readFileIfExists: (path: string) => Promise<string | null>,
	writeFile: (path: string, content: string) => Promise<void>,
	deleteFile: (path: string) => Promise<void>,
	options: StateApplyEditsOptions = {},
): Promise<StateApplyEditsResult> {
	const results: StateAppliedEditResult[] = [];
	let totalChanged = 0;
	const appliedSnapshots: Array<{ path: string; previous: string | null }> = [];

	try {
		for (const edit of edits) {
			const previous = await readFileIfExists(edit.path);
			const nextContent = edit.content;
			const changed = previous !== nextContent;

			if (changed && !options.dryRun) {
				await writeFile(edit.path, nextContent);
				appliedSnapshots.push({ path: edit.path, previous });
			}

			results.push({
				path: edit.path,
				changed,
				content: nextContent,
				diff: changed
					? diffContent(previous ?? "", nextContent, edit.path, edit.path)
					: "",
			});

			if (changed) {
				totalChanged++;
			}
		}
	} catch (error) {
		const rollback = options.rollbackOnError ?? true;
		const rollbackError = rollback
			? await rollbackSnapshots(appliedSnapshots, writeFile, deleteFile)
			: undefined;
		throw new StateBatchOperationError({
			operation: "applyEdits",
			message: error instanceof Error ? error.message : String(error),
			rolledBack: rollback,
			rollbackError,
		});
	}

	return {
		dryRun: options.dryRun ?? false,
		edits: results,
		totalChanged,
	};
}

export async function planTextEdits(
	instructions: StateEditInstruction[],
	readFileIfExists: (path: string) => Promise<string | null>,
): Promise<StateEditPlan> {
	const edits: StatePlannedEdit[] = [];
	let totalChanged = 0;

	for (const instruction of instructions) {
		const previous = await readFileIfExists(instruction.path);
		const content = await plannedContentForInstruction(instruction, previous);
		const changed = previous !== content;

		edits.push({
			instruction,
			path: instruction.path,
			changed,
			content,
			diff: changed
				? diffContent(
						previous ?? "",
						content,
						instruction.path,
						instruction.path,
					)
				: "",
		});

		if (changed) {
			totalChanged++;
		}
	}

	return {
		edits,
		totalChanged,
		totalInstructions: instructions.length,
	};
}

export function planToStateEdits(plan: StateEditPlan): Array<{
	path: string;
	content: string;
}> {
	return plan.edits.map((edit) => ({
		path: edit.path,
		content: edit.content,
	}));
}

async function plannedContentForInstruction(
	instruction: StateEditInstruction,
	previous: string | null,
): Promise<string> {
	if (instruction.kind === "write") {
		return instruction.content;
	}

	if (instruction.kind === "writeJson") {
		return stringifyJsonFileContent(
			instruction.value,
			instruction.path,
			instruction.options?.spaces,
		);
	}

	if (previous === null) {
		throw new Error(`ENOENT: no such file: ${instruction.path}`);
	}

	return replaceTextContent(
		previous,
		instruction.search,
		instruction.replacement,
		instruction.options,
	).content;
}
