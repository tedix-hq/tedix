import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({ changeRecords: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { workspaces: { changeRecords: mocks.changeRecords } },
	},
}));
import {
	changeRecordRange,
	collectChangeRecords,
	WorkspaceChangeRecordsPanel,
} from "./workspace-change-records-panel";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";

function page(sequences: number[], next: number | null) {
	return {
		workspaceId: WORKSPACE_ID,
		from: "2026-12-01T00:00:00.000Z",
		until: "2026-12-08T00:00:00.000Z",
		exportedAt: "2026-12-10T00:00:00.000Z",
		count: 5,
		records: sequences.map((sequence) => ({
			id: `r-${sequence}`,
			sequence,
			recordedAt: "2026-12-02T10:00:00.000Z",
			resource: "docs",
			operation: "write",
		})),
		nextAfterSequence: next,
	};
}

beforeEach(() => mocks.changeRecords.mockReset());

describe("workspace change records", () => {
	it("rejects an empty or reversed range", () => {
		expect(changeRecordRange("2026-12-05", "2026-12-04")).toBeNull();
		expect(changeRecordRange("2026-12-05", "2026-12-05")).not.toBeNull();
	});

	it("export follows nextAfterSequence through every page", async () => {
		const pages = new Map([
			[undefined, page([1, 2], 2)],
			[2, page([3, 4], 4)],
			[4, page([5], null)],
		]);
		const calls: Array<number | undefined> = [];
		const result = await collectChangeRecords(async (after) => {
			calls.push(after);
			return pages.get(after)!;
		});
		expect(calls).toEqual([undefined, 2, 4]);
		expect(result.records.map((r) => r.sequence)).toEqual([1, 2, 3, 4, 5]);
		expect(result.count).toBe(5);
		expect(result.nextAfterSequence).toBeNull();
	});

	it("stops a cursor that does not advance", async () => {
		await expect(
			collectChangeRecords(async () => page([1], 1)),
		).rejects.toThrow("did not advance");
	});

	it("shows the total and loads the next page from the cursor", async () => {
		mocks.changeRecords.mockImplementation(
			async (input?: { afterSequence?: number }) => {
				return input?.afterSequence === undefined
					? page([1, 2], 2)
					: page([3], null);
			},
		);
		const node = document.createElement("div");
		document.body.appendChild(node);
		const root = createRoot(node);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceChangeRecordsPanel workspaceId={WORKSPACE_ID} />
				</QueryClientProvider>,
			),
		);
		await act(async () => new Promise((done) => setTimeout(done, 10)));
		expect(
			node.querySelector("[data-change-records-count]")?.textContent,
		).toContain("5 records");
		expect(node.querySelectorAll("[data-change-record]")).toHaveLength(2);
		const more = [...node.querySelectorAll("button")].find(
			(b) => b.textContent === "Load more",
		)!;
		await act(async () => more.click());
		await act(async () => new Promise((done) => setTimeout(done, 10)));
		expect(node.querySelectorAll("[data-change-record]")).toHaveLength(3);
		expect(
			mocks.changeRecords.mock.calls.some(
				([input]) => input?.afterSequence === 2,
			),
		).toBe(true);
		expect(
			[...node.querySelectorAll("button")].some(
				(b) => b.textContent === "Load more",
			),
		).toBe(false);
		await act(async () => root.unmount());
		node.remove();
	});
});
