import type { UIMessage } from "ai";
import type { ReconciledComputerAcquisition } from "./computer-acquisition";
import type {
	RejectedFacetDispatch,
	ReturnedFacetDispatch,
} from "./facet-dispatch-journal";

interface ReconciledComputerEffect {
	executionId: string;
	terminal: boolean;
	running?: boolean;
	exitCode: number | null;
	canceled?: boolean;
	timedOut?: boolean;
}

export type ReconciledEffect =
	| ReconciledComputerEffect
	| ReconciledComputerAcquisition
	| RejectedFacetDispatch
	| ReturnedFacetDispatch;

export type ReconciledToolEffect = ReconciledEffect & { toolCallId: string };
export type ReconcileEffect = (
	runId: string,
	toolCallId: string,
) => Promise<ReconciledEffect | null>;

export const INTERRUPTED_EFFECTS =
	"Interrupted tool effects require reconciliation before recovery";

// These tools observe state without changing it; repeating a read after a reset
// needs no mutation receipt. Keep unknown tools and repository replacement fenced.
const REPLAY_SAFE_TOOL_NAMES = new Set([
	"artifact_list_files",
	"artifact_read_file",
	"ls",
	"find",
	"grep",
	"code_search",
	"deliverable_read_artifact",
	"read",
	"read_execution",
	"read_skill",
	"repo_load",
]);

export function isReplaySafeRecoveryTool(toolName: string): boolean {
	return REPLAY_SAFE_TOOL_NAMES.has(toolName);
}

export function terminalToolCallIds(parts: UIMessage["parts"]): Set<string> {
	return new Set(
		parts.flatMap((part) =>
			"toolCallId" in part &&
			"state" in part &&
			["output-available", "output-error", "output-denied"].includes(
				String(part.state),
			)
				? [part.toolCallId]
				: [],
		),
	);
}

export async function reconcileToolEffects(
	effectIds: string[],
	terminalIds: Set<string>,
	reconcile: (
		toolCallId: string,
	) => Promise<ReconciledEffect | null> | undefined,
): Promise<ReconciledToolEffect[] | null> {
	const resolved: ReconciledToolEffect[] = [];
	for (const toolCallId of effectIds) {
		if (terminalIds.has(toolCallId)) continue;
		const result = await reconcile(toolCallId);
		if (
			!result ||
			(result.terminal !== true &&
				(!("running" in result) || result.running !== true))
		)
			return null;
		resolved.push({ ...result, toolCallId });
	}
	return resolved;
}
