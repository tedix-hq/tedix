import { describe, expect, it, mock } from "bun:test";
import { workspaceChat } from "./chat";

const engineering = {
	id: "ws-eng",
	name: "Engineering",
	description: "Runner and Ship work",
	updatedAt: "2026-12-01T10:00:00.000Z",
	visibilityNotice:
		"Members of the destination workspace will be able to see this chat.",
};

function chat() {
	const showMoveProposal = mock();
	const destinations = mock(async () => [engineering]);
	return {
		showMoveProposal,
		destinations,
		api: workspaceChat({ destinations, showMoveProposal }),
	};
}

describe("chat move proposals", () => {
	it("only shows a card: the agent has no way to move the chat", async () => {
		const { api, showMoveProposal } = chat();
		expect(Object.keys(api).sort()).toEqual([
			"destinations",
			"handTo",
			"proposeMove",
		]);
		const result = await api.proposeMove({
			workspaceId: "ws-eng",
			reason: "This looks like Engineering work.",
		});
		expect(showMoveProposal).toHaveBeenCalledWith({
			targetWorkspaceId: "ws-eng",
			reason: "This looks like Engineering work.",
		});
		expect(result.message).toContain("Nothing has moved");
	});

	it("refuses a workspace the person cannot move this chat to", async () => {
		const { api, showMoveProposal } = chat();
		await expect(
			api.proposeMove({ workspaceId: "ws-other", reason: "Looks related." }),
		).rejects.toThrow("not one the person can move");
		await expect(
			api.proposeMove({ workspaceId: "ws-eng", reason: "  " }),
		).rejects.toThrow("reason");
		expect(showMoveProposal).not.toHaveBeenCalled();
	});

	it("fences workspace names and descriptions as outside data", async () => {
		const [place] = await chat().api.destinations();
		expect(place?.name).toContain("<<<external_workspace_name>>>");
		expect(place?.description).toContain(
			"<<<external_workspace_description>>>",
		);
	});

	it("is unavailable when the turn cannot ask the person", async () => {
		const api = workspaceChat({});
		await expect(api.destinations()).rejects.toThrow("signed-in person");
		await expect(
			api.proposeMove({ workspaceId: "ws-eng", reason: "x" }),
		).rejects.toThrow("signed-in person");
	});
});
