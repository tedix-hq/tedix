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
	it("finds a named shared destination and proposes a move without moving", async () => {
		const { api, destinations, showMoveProposal } = chat();
		destinations.mockResolvedValue([
			{ ...engineering, id: "ws-notes", name: "Engineering Notes" },
			engineering,
		]);
		expect(Object.keys(api).sort()).toEqual([
			"destinations",
			"handTo",
			"proposeMove",
		]);
		const matches = await api.destinations({ name: " engineering " });
		expect(matches.map(({ id }) => id)).toEqual(["ws-eng"]);
		expect(showMoveProposal).not.toHaveBeenCalled();
		const result = await api.proposeMove({
			workspaceId: ` ${matches[0]!.id} `,
			reason: "This looks like Engineering work.",
		});
		expect(showMoveProposal).toHaveBeenCalledWith({
			targetWorkspaceId: "ws-eng",
			reason: "This looks like Engineering work.",
		});
		expect(result.message).toContain("Nothing has moved");
	});

	it("treats a non-string destination name as no filter", async () => {
		const { api } = chat();
		const matches = await api.destinations({ name: 5 });
		expect(matches.map(({ id }) => id)).toEqual(["ws-eng"]);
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
