import { osApi, osChatMutationApi, osChatReadApi } from "@/lib/api";
import {
	abortableSleep,
	readQuickChatHomeOpenTurn,
	readQuickChatHomeTranscript,
	resumeQuickChatHomeTurn,
	runQuickChatHomeTurn,
} from "@/lib/quick-chat-home";
import {
	QUICK_CHAT_HOME_LABEL,
	type QuickChatHomeDeps,
} from "@/lib/quick-chat-home-helpers";

const quickChatHomeDeps: QuickChatHomeDeps = {
	enqueueMessage: (input, options) =>
		osChatMutationApi.kernelRuntime.enqueueMessage(input, options),
	readRun: (input, options) =>
		osChatReadApi.kernelRuntime.readRun(input, options),
	readMessages: (input) => osApi.kernelRuntime.readMessages(input),
	readRunEvents: (input, options) =>
		osChatReadApi.kernelRuntime.readRunEvents(input, options),
	randomUuid: () => crypto.randomUUID(),
	sleep: abortableSleep,
	now: () => Date.now(),
};

export function quickChatHomeOptions(
	authority: { permissions?: readonly string[] } | undefined,
) {
	if (authority?.permissions?.includes("os:run") !== true) return {};

	return {
		home: {
			label: QUICK_CHAT_HOME_LABEL,
			turn: (input: Parameters<typeof runQuickChatHomeTurn>[1]) =>
				runQuickChatHomeTurn(quickChatHomeDeps, input),
			transcript: ({ conversationId }: { conversationId: string }) =>
				readQuickChatHomeTranscript(quickChatHomeDeps, conversationId),
			openTurn: ({ conversationId }: { conversationId: string }) =>
				readQuickChatHomeOpenTurn(quickChatHomeDeps, conversationId),
			resume: (input: Parameters<typeof resumeQuickChatHomeTurn>[1]) =>
				resumeQuickChatHomeTurn(quickChatHomeDeps, input),
		},
	};
}
