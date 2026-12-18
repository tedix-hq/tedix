import { transcribeAudioAttachment } from "@tedix/voice/stt";
import { runKernel } from "../kernel";
import { planKernelWriteProposal } from "../kernel/write-proposal";
import { setKernelWriteExecutorForTest } from "../kernel/write-executor-hooks";
import { childRunPreviewFromEvents } from "../kernel/child-run-event-result";
import { delegationRunnerTestHooks } from "./delegation-runners";
import { setKernelTurnSoftDeadlineForTest } from "./operator-commands";

// Kernel — bounded LLM-backed typed route planner. Indirected
// through `activeKernel` so tests can stub it via the test hook below; the
// real `runKernel` is fail-soft (returns null when Azure is unconfigured or
// planning fails), so the handler always falls back to the heuristic responder.
export let activeKernel: typeof runKernel = runKernel;

// Approved-write layer (v1) — both legs are indirected for tests: the
// proposal planner makes live MCP `tools/list` + Azure calls and the executor
// makes the live `tools/call`, so kernel-runtime tests stub them the same way
// they stub the kernel. The real implementations are fail-soft. The executor
// latch lives in ./kernel/write-approval-settlement next to its only caller.
export let activeKernelWriteProposalPlanner: typeof planKernelWriteProposal =
	planKernelWriteProposal;

// Voice-note STT for the kernel path — indirected like the kernel/planner so
// tests stub it without real Azure/Workers-AI calls. The real implementation
// is `@tedix/voice/stt` (Gateway BYOK gpt-transcribe primary, Whisper fallback).
export let activeTranscribeAudio: typeof transcribeAudioAttachment =
	transcribeAudioAttachment;

/** @internal */
export const kernelRuntimeTestHooks = {
	...delegationRunnerTestHooks,
	setKernelForTest(fn: typeof runKernel | null) {
		activeKernel = fn ?? runKernel;
	},
	setKernelWriteProposalPlannerForTest(
		fn: typeof planKernelWriteProposal | null,
	) {
		activeKernelWriteProposalPlanner = fn ?? planKernelWriteProposal;
	},
	setKernelWriteExecutorForTest,
	setKernelTurnSoftDeadlineForTest,
	setTranscribeForTest(fn: typeof transcribeAudioAttachment | null) {
		activeTranscribeAudio = fn ?? transcribeAudioAttachment;
	},
	/**
	 * Pure projection of child-run event rows → the `childRunPreview` string the
	 * Tedix OS delegation receipt renders: the canonical `Raw result: …` envelope for a
	 * structured child result, or the prose fallback. Exposed so the producer's
	 * accept gate can be unit-tested against the SAME envelope the Tedix OS consumer
	 * unwraps without standing up the full enqueue/dispatch path.
	 */
	childRunPreviewFromEventsForTest: childRunPreviewFromEvents,
};
