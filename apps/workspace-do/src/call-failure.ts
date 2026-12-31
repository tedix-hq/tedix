import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { halfCharacterPath } from "@tedix/api-contract/utils/half-character-path";
import { sheetRowsDisagreement } from "@tedix/api-contract/utils/os-output-content";
/**
 * What the model reads when one of its calls fails. A call that throws, is
 * refused or carries text that cannot be saved ends that call only: the
 * reason goes back as the call's result, the model corrects it, and the turn
 * goes on.
 */

/** A rejection before the operation could change anything. */
export class CallNotApplied extends Error {}

/** Starts the refusal of a call that must name a project. */
export const WHICH_PROJECT = "Which project is this for?";

/** Check a call's arguments before it does anything. */
export function parseInput<T>(
	schema: { parse(input: unknown): T },
	input: unknown,
): T {
	try {
		return schema.parse(input);
	} catch (error) {
		throw new CallNotApplied(callFailureText(error));
	}
}

/**
 * Refuse a sheet whose rows and workbook disagree: only the workbook is
 * saved, so the rows would be shown as a change that never happens.
 */
export function refuseDisagreeingSheet(content: { kind: string }): void {
	if (content.kind !== "sheet") return;
	const disagreement = sheetRowsDisagreement(content as SheetContent);
	if (disagreement)
		throw new CallNotApplied(
			`Nothing was changed: the sheet's rows and its workbook disagree (${disagreement}). Only the workbook is saved. To change cells, use env.sheets.edit; to replace the sheet, send the same change in both rows and workbook, or send columns and rows without a workbook to rebuild it from the rows (cell formats and other sheets are then lost).`,
		);
}

export const unknownActionResult =
	"This action may have happened. Check the affected file or service’s activity history before trying again. Do not retry automatically.";

export const unsavedReadResult =
	"This read ran, but its result could not be saved. It changed nothing, so you may run it again.";

/** Why a call's arguments cannot be saved, or null when their text is whole. */
export function unsavableTextError(args: unknown[]): string | null {
	for (const [index, arg] of args.entries()) {
		const path = halfCharacterPath(arg, args.length > 1 ? `[${index}]` : "");
		if (path)
			return `Nothing was changed: ${path} holds half of a character, usually an emoji cut in two (an unpaired UTF-16 surrogate), which cannot be saved. Send whole characters and make the call again.`;
	}
	return null;
}

interface InputIssue {
	path: PropertyKey[];
	message: string;
}

function inputIssues(error: unknown): InputIssue[] | null {
	if (!(error instanceof Error) || error.name !== "ZodError") return null;
	const issues = (error as { issues?: unknown }).issues;
	if (!Array.isArray(issues) || issues.length === 0) return null;
	return issues.every(
		(issue): issue is InputIssue =>
			typeof issue === "object" &&
			issue !== null &&
			Array.isArray((issue as InputIssue).path) &&
			typeof (issue as InputIssue).message === "string",
	)
		? issues
		: null;
}

const MAX_CALL_FAILURE_LENGTH = 2_000;

/**
 * A thrown value as one readable line. Arguments a schema refuses name the
 * field and what it expected; a value that is not an Error is shown as it is
 * instead of as "[object Object]".
 */
export function callFailureText(error: unknown): string {
	const issues = inputIssues(error);
	if (issues)
		return `Invalid arguments: ${issues
			.map((issue) =>
				issue.path.length
					? `${issue.path.map(String).join(".")}: ${issue.message}`
					: issue.message,
			)
			.join("; ")}`.slice(0, MAX_CALL_FAILURE_LENGTH);
	if (error instanceof Error)
		return (error.message || error.name).slice(0, MAX_CALL_FAILURE_LENGTH);
	if (typeof error === "string" && error)
		return error.slice(0, MAX_CALL_FAILURE_LENGTH);
	let shown: string | undefined;
	try {
		shown = JSON.stringify(error);
	} catch {
		// Shown by String below.
	}
	return `The call threw ${shown ?? String(error)} instead of an Error`.slice(
		0,
		MAX_CALL_FAILURE_LENGTH,
	);
}
