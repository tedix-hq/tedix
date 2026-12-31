import { describe, expect, test } from "bun:test";
import {
	routineInboxUpdates,
	type WorkspaceUnreadItem,
	type WorkspaceUnreadList,
} from "@tedix/api-contract/schemas/workspace-unread";
import { stepLabel } from "./step-labels";

const item = (id: string, kind: WorkspaceUnreadItem["kind"]) => ({
	id,
	kind,
	byAgent: false,
	actorId: "a",
	occurredAt: "2026-12-31T22:00:00.000Z",
});

describe("Inbox changes in chat", () => {
	test("the clear card counts what goes and says what stays", () => {
		const list: WorkspaceUnreadList = {
			total: 10,
			groups: [
				{
					workspaceId: "11111111-1111-4111-8111-111111111111",
					workspaceName: "Home",
					latestAt: "2026-12-31T22:00:00.000Z",
					items: [
						item("1", "file"),
						item("2", "file"),
						item("3", "file"),
						item("4", "agent_reply"),
						item("5", "agent_reply"),
						item("6", "needs_decision"),
					],
				},
			],
			taskNews: [
				item("7", "task_comment"),
				item("8", "task_failed"),
				item("9", "task_assigned"),
			],
			workMentions: [item("10", "work_mention")],
		};
		const updates = routineInboxUpdates(list);
		// The same routine kinds the button sends, wherever the list keeps them.
		expect(updates.map(({ id }) => id)).toEqual(["1", "2", "3", "4", "5", "7"]);
		expect(updates.at(-1)?.workspaceId).toBeUndefined();
		expect(stepLabel("chat", "markInboxUpdatesRead", { updates }).label).toBe(
			"Clear 6 routine updates (3 files, 2 replies, 1 comment). Requests and mentions stay.",
		);
	});

	test("the mute card says what is muted and what still comes through", () => {
		expect(
			stepLabel("chat", "setResourceNews", {
				target: { type: "inbox_kind", kind: "task_comment" },
				choice: "mute",
			}).label,
		).toBe(
			"Mute routine comments on every task you follow. Mentions and review requests still come through.",
		);
	});
});
