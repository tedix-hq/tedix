import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const preview = vi.hoisted(() => vi.fn());
const purge = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			workspaces: { previewArchivedCleanup: preview, purgeArchived: purge },
			gadgets: { list: vi.fn(), restore: vi.fn(), delete: vi.fn() },
		},
	},
}));

import { ArchivedCleanupPreview } from "@/components/archived-cleanup-preview";

describe("ArchivedCleanupPreview", () => {
	it("sends the chosen kinds and date and shows counts and skip reasons", async () => {
		preview.mockResolvedValue({
			purgeId: "p1",
			dryRun: true,
			complete: false,
			stoppedBy: "work_budget",
			workspaces: {
				examined: 10,
				eligible: 6,
				deleted: 0,
				skipped: 4,
				skippedByReason: { active_share_links: 3, pinned: 1 },
				sampleIds: ["ws-1", "ws-2"],
				sampleSkipped: [],
				remaining: 5,
			},
			conversations: {
				examined: 2,
				eligible: 2,
				deleted: 0,
				skipped: 0,
				skippedByReason: {},
				sampleIds: ["c-1"],
				sampleSkipped: [],
				remaining: 0,
			},
		});
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		await act(async () => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<ArchivedCleanupPreview />
				</QueryClientProvider>,
			);
		});

		const boxes = container.querySelectorAll<HTMLInputElement>(
			'input[type="checkbox"]',
		);
		// Workspaces starts checked; add Chats (third).
		await act(async () => boxes[2]!.click());
		const date =
			container.querySelector<HTMLInputElement>('input[type="date"]')!;
		await act(async () => {
			const set = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!;
			set.call(date, "2026-01-15");
			date.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const button = [...container.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Preview cleanup"),
		)!;
		await act(async () => button.click());

		expect(preview).toHaveBeenCalledTimes(1);
		const input = preview.mock.calls[0]![0];
		expect(input.kinds).toEqual(["workspaces", "conversations"]);
		expect(input.archivedBefore).toBe(
			new Date("2026-01-15T00:00:00").toISOString(),
		);
		expect(input).not.toHaveProperty("dryRun");

		await vi.waitFor(() =>
			expect(container.textContent).toContain("6 eligible"),
		);
		const text = container.textContent ?? "";
		expect(text).toContain("4 skipped");
		expect(text).toContain("active share links: 3");
		expect(text).toContain("pinned: 1");
		expect(text).toContain("ws-1, ws-2");
		expect(text).toContain("5 more archived workspaces");
		act(() => root.unmount());
	});

	it("deletes after a clean preview and a typed DELETE, then continues from nextAfterId", async () => {
		const kindResult = {
			examined: 2,
			eligible: 2,
			deleted: 0,
			skipped: 0,
			skippedByReason: {},
			sampleIds: ["ws-1"],
			sampleSkipped: [],
			remaining: 0,
		};
		preview.mockResolvedValue({
			purgeId: "p2",
			dryRun: true,
			complete: true,
			stoppedBy: "finished",
			workspaces: kindResult,
		});
		purge
			.mockResolvedValueOnce({
				purgeId: "p3",
				dryRun: false,
				complete: false,
				stoppedBy: "work_budget",
				workspaces: {
					...kindResult,
					deleted: 2,
					remaining: 4,
					nextAfterId: "ws-2",
				},
			})
			.mockResolvedValueOnce({
				purgeId: "p4",
				dryRun: false,
				complete: true,
				stoppedBy: "finished",
				workspaces: { ...kindResult, deleted: 3, remaining: 0 },
			});
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		await act(async () => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<ArchivedCleanupPreview />
				</QueryClientProvider>,
			);
		});
		const find = (label: string) =>
			[...document.querySelectorAll("button")].find(
				(b) => b.textContent === label,
			)!;
		const date =
			container.querySelector<HTMLInputElement>('input[type="date"]')!;
		const typeInto = async (input: HTMLInputElement, value: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});

		expect(find("Delete permanently")).toBeUndefined();
		await typeInto(date, "2026-01-15");
		await act(async () => find("Preview cleanup").click());
		await vi.waitFor(() =>
			expect(find("Delete permanently").disabled).toBe(false),
		);

		await act(async () => find("Delete permanently").click());
		expect(find("Delete now").disabled).toBe(true);
		const confirm = document.querySelector<HTMLInputElement>(
			'[role="alertdialog"] input',
		)!;
		await typeInto(confirm, "DELETE");
		expect(find("Delete now").disabled).toBe(false);
		await act(async () => find("Delete now").click());

		expect(purge).toHaveBeenCalledTimes(1);
		expect(purge.mock.calls[0]![0]).toEqual({
			kinds: ["workspaces"],
			archivedBefore: new Date("2026-01-15T00:00:00").toISOString(),
			dryRun: false,
		});
		await vi.waitFor(() =>
			expect(container.textContent).toContain("2 deleted · 4 remaining"),
		);

		await act(async () => find("Continue deleting").click());
		expect(purge.mock.calls[1]![0]).toEqual({
			kinds: ["workspaces"],
			archivedBefore: new Date("2026-01-15T00:00:00").toISOString(),
			dryRun: false,
			resumeAfter: { workspaces: "ws-2" },
		});
		await vi.waitFor(() =>
			expect(container.textContent).toContain("3 deleted · 0 remaining"),
		);
		expect(container.textContent).not.toContain("Continue deleting");
		act(() => root.unmount());
	});
});
