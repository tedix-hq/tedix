import { expect, test } from "vite-plus/test";
import { WorkspaceChatTurnReadInputSchema } from "./workspace-chat-turn";

const ID = "0199f3c2-7d4e-7a11-8c5b-3f2a1d6e9b40";

test("reads every turn a workspace starts by the id activity shows", () => {
	const reads = (turnId: string) =>
		WorkspaceChatTurnReadInputSchema.safeParse({ workspaceId: ID, turnId })
			.success;
	for (const turnId of [
		ID,
		`chat-schedule:${ID}:1798480000000`,
		`review-reply:${ID}`,
		`checkout-reply:${ID}`,
		`investigation-offer-reply:${ID}`,
		`command-investigation-reply:${ID}`,
		`command-file-reply:${ID}`,
		`command-summary-reply:${ID}`,
		// The command was started by a turn that was automatic itself.
		`command-summary-reply:chat-schedule:${ID}:1798480000000`,
		`command-file-reply:checkout-reply:${ID}`,
		`agent-run-ended:${ID}`,
		`work-report:${ID}:0000000000000042:${ID}`,
	])
		expect([turnId, reads(turnId)]).toEqual([turnId, true]);
	for (const turnId of [
		"review-reply:x",
		"command-summary-reply:",
		`other-reply:${ID}`,
		`${ID}:lost`,
		` ${ID}`,
	])
		expect([turnId, reads(turnId)]).toEqual([turnId, false]);
});
