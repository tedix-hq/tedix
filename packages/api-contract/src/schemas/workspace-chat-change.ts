import type { WorkspaceFileState } from "./workspace-file-action";

export type WorkspaceChatOutputChange = {
	outputId: string;
	revision: number;
	revisionId?: string;
	title?: string;
};

/** Extra details on an applied approval, for the reply's change list. */
export type WorkspaceChatChange =
	| {
			kind: "file_action";
			item: WorkspaceFileState;
			before?: WorkspaceFileState;
			target: "app" | "output" | "other";
	  }
	| {
			kind: "work";
			workItemId: string;
			title?: string;
			before?: string;
			after?: string;
	  }
	| { kind: "outside" };
