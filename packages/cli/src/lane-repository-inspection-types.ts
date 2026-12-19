export type LaneInspectionOperation = "status" | "diff" | "read";

export type LaneInspectionResult = {
	baselineSha: string;
	currentSha: string;
	generationId: string;
	kind: "git" | "file" | "symlink";
	dataBase64: string;
	stderrBase64: string;
	exitCode: number;
	timedOut: boolean;
	truncated: boolean;
	truncationReasons: Array<
		"byte_limit" | "entry_limit" | "hunk_limit" | "line_limit" | "timeout"
	>;
	files?: Array<{
		path: string;
		status:
			| "added"
			| "deleted"
			| "modified"
			| "type_changed"
			| "unmerged"
			| "untracked"
			| "unknown";
		rawStatus: string;
		untracked: boolean;
	}>;
	entryCount?: number;
	binary?: boolean;
	skipReason?:
		| "binary"
		| "command_failed"
		| "invalid_utf8"
		| "unsupported_content_filter"
		| null;
	hunks?: LaneDiffHunk[];
	size?: number;
};

export type LaneDiffHunk = {
	header: string;
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	lines: Array<{
		kind: "addition" | "context" | "deletion" | "meta";
		content: string;
		oldLine: number | null;
		newLine: number | null;
	}>;
};
