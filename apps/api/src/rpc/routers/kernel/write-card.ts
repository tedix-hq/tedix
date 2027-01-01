import { SheetRangeRecoverySchema } from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookRangeText } from "@tedix/api-contract/utils/os-workbook-pivot";
import { boundedArgsJson } from "./runtime-shared";
import { OUTPUT_EDIT_RECEIPT_VERBS, plainReceiptTitle } from "./write-receipt";
import type { KernelWriteProposal } from "./write-proposal";

export function kernelWriteSummary(
	proposal: Pick<
		KernelWriteProposal,
		"args" | "toolName" | "outputTitle" | "destinationTitle" | "additionalArgs"
	>,
): string {
	const { args, toolName, outputTitle, destinationTitle } = proposal;
	const tool = /^os(?:\.|__)(.+)$/.exec(toolName)?.[1];
	const name = outputTitle
		? `“${plainReceiptTitle(outputTitle)}”`
		: "your output";
	let summary: string;
	if (tool === "create_os_output") {
		const kind =
			typeof args.kind === "string" ? plainReceiptTitle(args.kind) : "document";
		const title =
			typeof args.title === "string"
				? ` “${plainReceiptTitle(args.title)}”`
				: "";
		summary = `Create ${kind}${title}`;
	} else if (
		tool === "set_os_sheet_range" &&
		typeof args.startRow === "number" &&
		typeof args.startColumn === "number" &&
		Array.isArray(args.cells)
	) {
		const sheet = outputTitle ? name : "your sheet";
		const recovery = SheetRangeRecoverySchema.safeParse(args.restoreFrom);
		if (recovery.success) {
			const { range, revision } = recovery.data;
			return `Restore ${workbookRangeText(range)} in ${sheet} from version ${revision}`;
		}
		const width = args.cells.reduce(
			(maxWidth, row) =>
				Array.isArray(row) ? Math.max(maxWidth, row.length) : maxWidth,
			0,
		);
		if (width === 0) return `Update cells in ${sheet}`;

		const range = workbookRangeText({
			rowStart: args.startRow,
			rowEnd: args.startRow + args.cells.length - 1,
			columnStart: args.startColumn,
			columnEnd: args.startColumn + width - 1,
		});
		summary = `Update cells ${range} in ${sheet}`;
	} else if (
		(toolName.split(/\.|__/).at(-1) ?? toolName) === "create_work_items" &&
		typeof args.title === "string"
	) {
		// Say what is created and where, never the tool's name: a Work item
		// titled after an approval problem read as an unrelated policy card.
		const where = destinationTitle
			? ` in ${plainReceiptTitle(destinationTitle)}`
			: "";
		const titles = [args, ...(proposal.additionalArgs ?? [])].map((item) =>
			typeof item.title === "string"
				? `“${plainReceiptTitle(item.title)}”`
				: "an untitled item",
		);
		summary = `Create ${titles.length} Work ${titles.length === 1 ? "item" : "items"}${where}: ${titles.join(", ")}`;
	} else if (tool === "rename_os_gadget" && typeof args.name === "string") {
		summary = `Rename the app to “${plainReceiptTitle(args.name)}”`;
	} else if (tool && OUTPUT_EDIT_RECEIPT_VERBS.has(tool)) {
		summary =
			tool === "rename_os_output" && typeof args.title === "string"
				? `Rename ${name} to “${plainReceiptTitle(args.title)}”`
				: `Update ${name}`;
	} else {
		const action = plainReceiptTitle(
			(toolName.split(/\.|__/).at(-1) ?? toolName).replace(/_/g, " "),
		);
		const details = ["title", "name", "to", "subject", "amount"].flatMap(
			(key) => {
				const value = args[key];
				return typeof value === "string" || typeof value === "number"
					? [`${key}: ${plainReceiptTitle(String(value))}`]
					: [];
			},
		);
		summary = `${action.charAt(0).toUpperCase()}${action.slice(1)}${details.length ? ` — ${details.join("; ")}` : ""}`;
	}
	return summary;
}

/** Operator-facing confirmation card for a parked Kernel write. */
export function kernelWriteCardContent(input: {
	approvalRequestId: string;
	proposal: Pick<
		KernelWriteProposal,
		| "appSlug"
		| "args"
		| "toolName"
		| "outputTitle"
		| "destinationTitle"
		| "additionalArgs"
	> & { reasoning?: string | null };
}): string {
	const { args, toolName } = input.proposal;
	return [
		`${kernelWriteSummary(input.proposal)}.`,
		...(toolName === "projects.create_factory" && input.proposal.reasoning
			? [input.proposal.reasoning]
			: []),
		"The write runs with your connection, or your organization’s connection if you have none.",
		"Nothing has been executed. Use the Approve or Reject button to decide.",
		"### Details",
		`Tool: \`${toolName}\` on ${input.proposal.appSlug}`,
		`Request: ${input.approvalRequestId}`,
		`Arguments: ${boundedArgsJson(args)}`,
	].join("\n\n");
}
