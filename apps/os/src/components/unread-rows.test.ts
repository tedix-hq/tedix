import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { describe, expect, it } from "vite-plus/test";
import { unreadRows } from "./unread-rows";
import { unreadItemHref } from "./unread-item-href";

const file = (id: string, outputId?: string): WorkspaceUnreadItem => ({
	id,
	kind: "file",
	byAgent: false,
	actorId: "actor",
	occurredAt: "2026-12-19T10:00:00Z",
	outputId,
});

describe("unreadRows", () => {
	it("groups file items with the same outputId into one row", () => {
		const rows = unreadRows([file("2", "out-1"), file("1", "out-1")]);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.count).toBe(2);
		expect(rows[0]?.item.id).toBe("2");
	});

	it("keeps different files and files without an output apart", () => {
		const rows = unreadRows([
			file("3", "out-1"),
			file("2", "out-2"),
			file("1"),
		]);
		expect(rows.map((r) => r.count)).toEqual([1, 1, 1]);
	});

	it("groups task comments while keeping the exact mention and cancellation links", () => {
		const task = (
			id: string,
			kind: WorkspaceUnreadItem["kind"],
		): WorkspaceUnreadItem => ({
			...file(id),
			kind,
			workItemId: "task-1",
		});
		const rows = unreadRows([
			task("cancelled", "task_cancelled"),
			task("newest", "task_comment"),
			task("mention", "work_mention"),
			task("older", "task_comment"),
		]);
		expect(rows.map(({ count }) => count)).toEqual([1, 2, 1]);
		expect(rows.map(({ item }) => unreadItemHref("work", item))).toEqual([
			"/work/items/task-1?news=cancelled",
			"/work/items/task-1?tab=activity&comment=newest&news=newest",
			"/work/items/task-1?tab=activity&comment=mention",
		]);
	});
});
