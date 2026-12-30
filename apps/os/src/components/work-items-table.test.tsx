import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkExecutorSchema } from "@tedix/api-contract/schemas/work-execution";
import {
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { WorkItemRow } from "./work-items-columns";
import { WorkTable } from "./work-items-table";

function row(executor: string): WorkItemRow {
	return {
		id: executor,
		title: `Review ${executor} work`,
		disposition: "proposed",
		priority: "normal",
		projectId: null,
		parentWorkItemId: null,
		accountableOwnerType: "user",
		accountableOwnerId: "owner",
		dueDate: null,
		deadline: null,
		executorType: null,
		executorId: executor,
		createdAt: "2026-12-18T00:00:00Z",
		updatedAt: "2026-12-18T00:00:00Z",
		workKind: "coding",
		version: 1,
	};
}

it("opens the actions of an open task", async () => {
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const client = new QueryClient();
	const router = createRouter({ routeTree: createRootRoute() });
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<RouterContextProvider router={router}>
						<WorkTable items={[row("codex")]} planned />
					</RouterContextProvider>
				</QueryClientProvider>,
			),
		);
		await act(async () =>
			container
				.querySelector<HTMLButtonElement>('button[aria-label^="Actions for"]')
				?.click(),
		);
		expect(document.body.textContent).toContain("Change priority");
		expect(document.body.textContent).toContain("Cancel task");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

it("derives facts once per row across table columns and the mobile list", async () => {
	const items = ["codex", "opencode"].map(row);
	const parse = vi.spyOn(WorkExecutorSchema, "safeParse");
	const container = document.createElement("div");
	const root = createRoot(container);
	const client = new QueryClient();
	const render = (owner: string) =>
		act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkTable
						items={items}
						principalNames={new Map([["user:owner", owner]])}
						planned
					/>
				</QueryClientProvider>,
			);
		});

	try {
		await render("First name");
		expect(parse.mock.calls).toEqual([["codex"], ["opencode"]]);
		expect(container.querySelector("table")?.textContent).toContain(
			"Review proposal",
		);
		expect(container.querySelector("ul")?.textContent).toContain(
			"Review proposal",
		);

		parse.mockClear();
		await render("Updated name");
		expect(parse.mock.calls).toEqual([["codex"], ["opencode"]]);
		expect(container.textContent).toContain("Updated name");
		expect(container.textContent).not.toContain("First name");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		parse.mockRestore();
	}
});

it("fits the Done table and keeps its Result link visible", async () => {
	const item: WorkItemRow = {
		...row("codex"),
		disposition: "completed",
	};
	const container = document.createElement("div");
	const root = createRoot(container);
	const client = new QueryClient();

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkTable items={[item]} planned={false} />
				</QueryClientProvider>,
			),
		);
		const table = container.querySelector("table");
		expect(table?.className).toContain("min-w-0");
		expect(table?.className).not.toContain("min-w-[64rem]");
		expect(
			[...container.querySelectorAll("th")].find(
				(header) => header.textContent === "Result",
			)?.style.width,
		).toBe("7.5rem");
		expect(container.textContent).toContain("View result");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
