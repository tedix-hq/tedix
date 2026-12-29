import type { WorkspaceChatModelChoice } from "@tedix/api-contract/schemas/model-catalog";
import { ownModelGoneText } from "@tedix/api-contract/schemas/model-fallback";

/** The chat's model ran on someone's own AI and can't answer any more. */
export class OwnModelGoneError extends Error {
	readonly code = "model_unavailable";
	constructor(
		id: string,
		/** What the person may choose instead. */
		readonly offered: WorkspaceChatModelChoice[],
	) {
		super(ownModelGoneText(id));
		this.name = "OwnModelGoneError";
	}
}
