import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { describe, expect, it } from "vite-plus/test";
import { unreadItemLabel, unreadRowPreview, unreadRows } from "./unread-rows";
import { unreadItemHref } from "./unread-item-href";
import { validateWorkspaceSearch } from "@/lib/canvas-search";
import { readOsLocale, setOsLocale } from "@/shared/os-locale";

const file = (id: string, outputId?: string): WorkspaceUnreadItem => ({
	id,
	kind: "file",
	byAgent: false,
	actorId: "actor",
	occurredAt: "2026-12-19T10:00:00Z",
	outputId,
});

describe("unreadRows", () => {
	it("switches generated labels and grouped previews without translating record content", () => {
		const item = {
			...file("comment"),
			kind: "task_comment" as const,
			actorName: "Someone",
		};
		const locale = readOsLocale();
		try {
			setOsLocale("de-DE");
			expect(unreadItemLabel(item)).toBe("Neuer Aufgabenkommentar");
			expect(unreadRowPreview({ item, count: 1 })).toBe(
				"Someone: 1 neuer Kommentar",
			);
			expect(unreadRowPreview({ item, count: 2 })).toBe("2 neue Kommentare");
			expect(unreadItemLabel({ ...item, title: "New task comment" })).toBe(
				"New task comment",
			);
		} finally {
			setOsLocale(locale);
		}
	});
	it("keeps a scheduled reminder visible beside chat replies and links to its settings", () => {
		const conversationId = "00000000-0000-4000-8000-000000000001";
		const reminder = {
			...file("reminder"),
			kind: "scheduled_reminder" as const,
			title: "Invoice follow-up",
			conversationId,
			chatScheduleId: "00000000-0000-4000-8000-000000000002",
		};
		const rows = unreadRows([
			{ ...reminder, id: "reply", kind: "agent_reply" },
			reminder,
		]);
		expect(rows).toHaveLength(2);
		expect(unreadItemLabel(rows[1]!.item)).toBe(
			"Scheduled reminder · Invoice follow-up",
		);
		const href = new URL(
			unreadItemHref("work", reminder),
			"https://example.test",
		);
		expect(
			validateWorkspaceSearch({
				...Object.fromEntries(href.searchParams),
				chatDetails: JSON.parse(href.searchParams.get("chatDetails")!),
			}),
		).toMatchObject({
			conversation: conversationId,
			pane: "chat",
			chatDetails: true,
		});
	});
	it("includes a personal note only when the sender supplied one", () => {
		const item = {
			...file("share"),
			kind: "shared" as const,
			actorName: "Mira",
		};
		expect(unreadRowPreview({ item, count: 1 })).toBe(
			"Mira shared this with you",
		);
		expect(
			unreadRowPreview({
				item: { ...item, note: "Check the price" },
				count: 1,
			}),
		).toBe("Mira shared this with you: Check the price");
	});

	it.each([
		[
			"file_suggestion_accepted",
			"file-id:2:1",
			"Mira accepted your suggestion",
		],
		["file_suggestion_refused", "file-id:3:2", "Mira refused your suggestion"],
		[
			"file_thread_resolved",
			"comment:thread-id",
			"Mira resolved a comment thread you took part in",
		],
	] as const)(
		"opens the place named by a %s notice",
		(kind, passage, preview) => {
			const item = {
				...file("notice-id", "file-id"),
				kind,
				passage,
				actorName: "Mira",
			};
			expect(unreadRowPreview({ item, count: 1 })).toBe(preview);
			const href = new URL(
				unreadItemHref("work", item),
				"https://example.test",
			);
			expect(href.searchParams.get("workpiece")).toBe("output:file-id");
			expect(href.searchParams.get("passage")).toBe(passage);
		},
	);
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
