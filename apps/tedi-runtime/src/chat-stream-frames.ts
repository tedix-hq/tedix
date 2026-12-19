import { createRuntimePhaseTracker } from "./chat-runtime-phase";
import type { ChatStreamHub } from "./chat-stream-hub";
import { createToolInputProgress } from "./chat-tool-input-progress";

/** Turn facet output into chat frames and keep the partial text count for failure traces. */
export function createChatStreamFrames(hub: ChatStreamHub, runId: string) {
	const phaseTracker = createRuntimePhaseTracker();
	const toolInputProgress = createToolInputProgress();
	let partialTextLength = 0;

	return {
		start() {
			hub.emit(runId, phaseTracker.start());
		},
		get partialTextLength() {
			return partialTextLength;
		},
		onDelta(text: string) {
			if (!text) return;
			partialTextLength += text.length;
			hub.emit(runId, { kind: "delta", text });
		},
		onChunk(body: string) {
			hub.emit(runId, { kind: "chunk", body });
			const phase = phaseTracker.read(body);
			if (phase) hub.emit(runId, phase);
			const inputProgress = toolInputProgress.read(body);
			if (inputProgress) hub.emit(runId, inputProgress);
		},
	};
}
