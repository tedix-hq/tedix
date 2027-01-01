import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { SheetChange } from "@tedix/api-contract/utils/sheet-changes";
import type { StagedWorkDestination } from "@tedix/api-contract/schemas/workspace-work-chat";

export type StagedOutputPreview = {
	output: {
		id: string;
		kind: OsOutputContent["kind"];
		title: string;
		status: "active" | "archived";
		revision: number;
		revisionId: string | null;
		updatedAt: string;
		content: OsOutputContent;
	};
	baseRevision: number | null;
	baseContent: OsOutputContent | null;
};

/** What the review card shows for one staged change. */
export interface WorkspaceChatStagedCard {
	kind: "output" | "work" | "file_action";
	/** Nothing decided by then expires, and nothing is applied. */
	expiresAt: string;
	/** The first changes to a sheet, and exactly how many more there are. */
	sheet?: { changes: SheetChange[]; more?: number; shortened?: true };
	/** Lines the staged file adds and removes, at most a few of each. */
	diff?: {
		added: string[];
		removed: string[];
		moreAdded?: number;
		moreRemoved?: number;
	};
	/** A new sheet's first rows, in place of `diff`. */
	table?: {
		columns: string[];
		rows: string[][];
		moreRows?: number;
		moreColumns?: number;
		moreTabs?: number;
	};
	/** It stands in the document itself, as suggestions people can decide there. */
	suggested?: true;
	/** The staged change this one builds on. */
	dependsOn?: string;
	work?: StagedWorkDestination;
}
