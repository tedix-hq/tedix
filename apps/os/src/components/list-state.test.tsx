import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { ListEmpty, ListState, type ListQuery } from "./list-state";

function query(overrides: Partial<ListQuery> = {}): ListQuery {
	return {
		isPending: false,
		isError: false,
		isFetching: false,
		error: null,
		data: undefined,
		refetch: vi.fn(),
		...overrides,
	};
}

function list(state: ListQuery, rows: string[] = []) {
	return (
		<ListState
			query={state}
			label="workspaces"
			rows={2}
			isEmpty={rows.length === 0}
			empty={
				<ListEmpty
					title="No workspaces yet"
					description="Create a workspace to start."
				/>
			}
		>
			{() => rows.map((row) => <p key={row}>{row}</p>)}
		</ListState>
	);
}

describe("list loading, empty and error states", () => {
	it("shows labelled skeleton rows while the first read is pending", () => {
		const host = document.createElement("div");
		host.innerHTML = renderToStaticMarkup(list(query({ isPending: true })));
		const status = host.querySelector('[role="status"]');
		expect(status?.getAttribute("aria-label")).toBe("Loading workspaces");
		expect(host.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2);
		expect(host.textContent).not.toContain("No workspaces yet");
	});

	it("says what to do next when the read returns no rows", () => {
		const html = renderToStaticMarkup(list(query({ data: { items: [] } })));
		expect(html).toContain("No workspaces yet");
		expect(html).toContain("Create a workspace to start.");
		expect(html).not.toContain('role="alert"');
	});

	it("shows only the failure, never an empty list, when the first read fails", () => {
		const html = renderToStaticMarkup(
			list(query({ isError: true, error: new Error("Read failed") })),
		);
		expect(html).toContain("Workspaces could not be loaded");
		expect(html).toContain("Retry");
		expect(html).not.toContain("No workspaces yet");
	});

	it("keeps loaded rows after a failed refresh and retries only on click", async () => {
		const state = query({
			isError: true,
			error: new Error("Read failed"),
			data: { items: ["Launch"] },
		});
		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () => root.render(list(state, ["Launch"])));
			expect(container.textContent).toContain("Workspaces could not refresh");
			expect(container.textContent).toContain("Launch");
			expect(state.refetch).not.toHaveBeenCalled();
			const retry = Array.from(container.querySelectorAll("button")).find(
				(button) => button.textContent === "Retry",
			);
			await act(async () => retry?.click());
			expect(state.refetch).toHaveBeenCalledOnce();
		} finally {
			await act(async () => root.unmount());
		}
	});
});
