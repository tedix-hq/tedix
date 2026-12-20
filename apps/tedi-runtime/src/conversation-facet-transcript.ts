import type { ConversationFacet } from "./conversation-facet";
import { createPiEventProjection } from "./pi-event-projection";
import { sessionUserInput } from "./pi-session-messages";
import type { PiApplicationProjection } from "./pi-types";

export function createConversationTranscriptProjection(
	facet: ConversationFacet,
): Pick<PiApplicationProjection, "input" | "message" | "event"> {
	const message: PiApplicationProjection["message"] = (entry) =>
		facet.projectDisplayMessage(entry);
	return {
		input: async (input) =>
			sessionUserInput(await facet["imageBridge"]().project(input)),
		message,
		event: createPiEventProjection(message),
	};
}
