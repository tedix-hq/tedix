import { redact } from "./hooks/decision-capture-redact";
import type { SessionFacts } from "./learn-facts";
import { scrub } from "./learn-sessions";
import type { TranscriptFile } from "./learn-transcripts";

export const cleanFactText = (
	text: string,
	limit: number,
	keep: "head" | "tail" = "head",
) => redact(scrub(text).replace(/\s+/g, " ").trim(), limit, keep)[0];

export function emptyFacts(file: TranscriptFile): SessionFacts {
	return {
		key: "",
		harness: file.harness,
		sessionId: "",
		kind: file.subagent ? "subagent" : "interactive",
		parent: null,
		cwd: null,
		repository: null,
		repoUrl: null,
		branch: null,
		title: null,
		brief: null,
		from: "",
		to: "",
		activeMinutes: 0,
		asks: [],
		askCount: 0,
		hours: [],
		lastAgent: "",
		tools: {},
		mcp: {},
		skills: {},
		commands: {},
		filesWritten: [],
		commits: [],
		pushes: 0,
		urls: [],
		searches: [],
		workItems: {},
		outputs: [],
		artifacts: [],
		cliWorkspaces: [],
		delegated: [],
		errors: [],
		errorCount: 0,
		toolCalls: 0,
		subagents: 0,
	};
}
