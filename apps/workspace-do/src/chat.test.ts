import { describe, expect, it, mock } from "bun:test";
import {
	MOVE_UNAVAILABLE,
	OTHER_MOVE_UNAVAILABLE,
	workspaceChat,
} from "./chat";

const engineering = {
	id: "ws-eng",
	name: "Engineering",
	description: "Runner and Ship work",
	updatedAt: "2026-12-01T10:00:00.000Z",
	visibilityNotice:
		"Members of the destination workspace will be able to see this chat.",
};

function chat(items = [engineering]) {
	const showMoveProposal = mock();
	return {
		showMoveProposal,
		api: workspaceChat({ destinations: async () => items, showMoveProposal }),
	};
}

describe("chat move proposals", () => {
	it("fences the exact workspace match and proposes it only on request", async () => {
		const { api, showMoveProposal } = chat([
			{ ...engineering, id: "ws-notes", name: "Engineering Notes" },
			engineering,
		]);
		const matches = await api.destinations({ name: " engineering " });
		expect(matches.map(({ id }) => id)).toEqual(["ws-eng"]);
		const place = matches[0]!;
		expect(place.name).toContain("<<<external_workspace_name>>>");
		expect(place.description).toContain("<<<external_workspace_description>>>");
		expect(showMoveProposal).not.toHaveBeenCalled();
		const result = await api.proposeMove({
			workspaceId: ` ${place.id} `,
			reason: "This looks like Engineering work.",
		});
		expect(showMoveProposal).toHaveBeenCalledWith({
			targetWorkspaceId: "ws-eng",
			reason: "This looks like Engineering work.",
		});
		expect(result.proposed).toBe(true);
	});

	it("treats a non-string destination name as no filter", async () => {
		const { api } = chat();
		const matches = await api.destinations({ name: 5 });
		expect(matches.map(({ id }) => id)).toEqual(["ws-eng"]);
	});

	it("shows no proposal for an unauthorized workspace or a blank reason", async () => {
		const { api, showMoveProposal } = chat();
		await expect(
			api.proposeMove({ workspaceId: "ws-other", reason: "Looks related." }),
		).rejects.toThrow();
		await expect(
			api.proposeMove({ workspaceId: "ws-eng", reason: "  " }),
		).rejects.toThrow();
		expect(showMoveProposal).not.toHaveBeenCalled();
	});

	it("names another chat on the card, or refuses where its chats are not private", async () => {
		const showMoveProposal = mock();
		const input = { workspaceId: "ws-eng", reason: "Asked for.", chatId: "c2" };
		const destinations = async () => [engineering];
		await workspaceChat({
			destinations,
			showMoveProposal,
			otherChat: async (id) => ({ id, title: "Runner rollout" }),
		}).proposeMove(input);
		expect(showMoveProposal).toHaveBeenCalledWith({
			targetWorkspaceId: "ws-eng",
			reason: "Asked for.",
			otherChat: { id: "c2", title: "Runner rollout" },
		});
		showMoveProposal.mockClear();
		// Without the check it must never fall back to moving this chat.
		await expect(
			workspaceChat({ destinations, showMoveProposal }).proposeMove(input),
		).rejects.toThrow(OTHER_MOVE_UNAVAILABLE);
		expect(showMoveProposal).not.toHaveBeenCalled();
	});

	it("is unavailable when the turn cannot ask the person", async () => {
		const api = workspaceChat({});
		await expect(api.destinations()).rejects.toThrow(MOVE_UNAVAILABLE);
		await expect(
			api.proposeMove({ workspaceId: "ws-eng", reason: "x" }),
		).rejects.toThrow(MOVE_UNAVAILABLE);
	});
});

describe("chat questions", () => {
	it("shows choices to pick from, and refuses a recommendation that is not one of them", async () => {
		const showQuestion = mock();
		const api = workspaceChat({ showQuestion });
		const question = {
			text: "Who is this for?",
			choices: ["Customers", "The team"],
			recommended: "Customers",
		};
		expect((await api.ask(question)).asked).toBe(true);
		expect(showQuestion).toHaveBeenCalledWith(question);
		expect(api.ask({ ...question, recommended: "Both" })).rejects.toThrow(
			"must be one of the choices",
		);
		expect(workspaceChat({}).ask(question)).rejects.toThrow(
			"Ask in your reply instead",
		);
	});
});

it("prepares a correction form through the chat binding without a recipient", async () => {
	const prepareCorrection = mock(async () => ({
		form: "/chat?correctionDraft=draft",
	}));
	const api = workspaceChat({ prepareCorrection });
	const input = {
		turnId: crypto.randomUUID(),
		outputId: crypto.randomUUID(),
		note: "The current sheet includes two more responses.",
	};
	await expect(api.prepareCorrection(input)).resolves.toEqual({
		form: "/chat?correctionDraft=draft",
	});
	expect(prepareCorrection).toHaveBeenCalledWith(input);
	await expect(
		api.prepareCorrection({ ...input, recipientId: "alex" }),
	).rejects.toThrow();
	await expect(workspaceChat({}).prepareCorrection(input)).rejects.toThrow();
	expect(prepareCorrection).toHaveBeenCalledTimes(1);
});
