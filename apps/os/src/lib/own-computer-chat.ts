import {
	isOwnPlanModelId,
	OWN_PLAN_MODELS,
} from "@tedix/api-contract/schemas/runner-chat-turn";

/** What a reply on the person's own computer needs, said before they choose it. */
export const OWN_COMPUTER_NEEDS =
	"Tedix must be open and online on your computer.";

/** What such a reply leaves out, said before they choose it and while it is on. */
export const OWN_COMPUTER_LIMITS =
	"It reads the chat and attached documents, but can’t see pictures or use your connected apps.";

/** Who answers a chat that runs on the person's own computer. */
export function ownComputerAnswers(modelId: string | undefined) {
	const agent = isOwnPlanModelId(modelId)
		? OWN_PLAN_MODELS[modelId].agent
		: "A model";
	return `${agent} on your computer answers this chat.`;
}
