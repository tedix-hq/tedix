import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AppOperationsList } from "./app-operations-list";

const { listOperations, open, invokeOperation, warn } = vi.hoisted(() => ({
	listOperations: vi.fn(),
	open: vi.fn(),
	invokeOperation: vi.fn(),
	warn: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { osAppRuntime: { listOperations, open, invokeOperation } },
}));

vi.mock("@/components/kumo/toast", () => ({
	toast: { warning: warn },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("reloads the app's operations when Retry is clicked after a load error", async () => {
	listOperations
		.mockRejectedValueOnce(new Error("Request failed"))
		.mockResolvedValueOnce({ revisionId: "revision", operations: [] });
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient();

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AppOperationsList workspaceId="workspace" gadgetId="app" />
				</QueryClientProvider>,
			);
		});
		const retry = await vi.waitFor(() => {
			const error = container.querySelector('[data-slot="load-error"]');
			expect(error?.textContent).toContain(
				"Could not load this app's operations.",
			);
			const button = [...(error?.querySelectorAll("button") ?? [])].find(
				(button) => button.textContent === "Retry",
			);
			if (!button) throw new Error("Retry button is missing");
			expect(button.disabled).toBe(false);
			return button;
		});
		await act(async () => retry.click());
		await vi.waitFor(() => {
			expect(container.textContent).toContain(
				"This app declares no operations.",
			);
		});
		expect(listOperations.mock.calls.map(([input]) => input)).toEqual([
			{ workspaceId: "workspace", gadgetId: "app" },
			{ workspaceId: "workspace", gadgetId: "app" },
		]);
		expect(container.querySelector('[data-slot="load-error"]')).toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

it("closes a stale confirmation and reloads the operations without invoking it", async () => {
	const operation = {
		name: "update",
		description: "Old operation",
		effect: "write",
		input: {},
	};
	const latest = {
		revisionId: "new",
		operations: [{ ...operation, description: "Updated operation" }],
	};
	const reload = Promise.withResolvers<typeof latest>();
	listOperations
		.mockClear()
		.mockResolvedValueOnce({ revisionId: "old", operations: [operation] })
		.mockReturnValueOnce(reload.promise);
	open.mockResolvedValueOnce({ revisionId: "new", session: "session" });

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient();
	const button = (parent: ParentNode, label: string) =>
		[...parent.querySelectorAll("button")].find(
			(button) => button.textContent === label,
		);
	const dialog = () => document.querySelector('[role="alertdialog"]');

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AppOperationsList workspaceId="workspace" gadgetId="app" />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button(container, "Run")).toBeDefined());
		await act(async () => button(container, "Run")!.click());
		await act(async () => button(container, "Review and run")!.click());
		expect(dialog()?.textContent).toContain("Run update?");
		await act(async () => button(dialog()!, "Run")!.click());

		await vi.waitFor(() => {
			expect(dialog()).toBeNull();
			expect(button(container, "Review and run")?.disabled).toBe(true);
		});
		expect(button(document, "Try again")).toBeUndefined();
		expect(warn).toHaveBeenCalledWith(
			"This app changed since the list loaded. Review the reloaded operations before running one.",
		);
		expect(listOperations).toHaveBeenCalledTimes(2);
		expect(invokeOperation).not.toHaveBeenCalled();

		await act(async () => reload.resolve(latest));
		await vi.waitFor(() => {
			expect(container.textContent).toContain("Updated operation");
			expect(button(container, "Run")?.disabled).toBe(false);
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

it("shows required field errors in red and associates them with the controls", async () => {
	listOperations.mockResolvedValueOnce({
		revisionId: "revision",
		operations: [
			{
				name: "lookup",
				effect: "read",
				description: "Look up a record.",
				input: {
					properties: {
						name: { type: "string" },
						format: { enum: ["short", "long"] },
						includeDetails: { type: "boolean" },
					},
					required: ["name", "format"],
				},
			},
		],
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient();

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AppOperationsList workspaceId="workspace" gadgetId="app" />
				</QueryClientProvider>,
			);
		});
		const run = await vi.waitFor(() => {
			const button = container.querySelector("button");
			if (!button) throw new Error("Run button is missing");
			return button;
		});
		await act(async () => run.click());
		const submit = container.querySelector<HTMLButtonElement>(
			"button[type=submit]",
		);
		if (!submit) throw new Error("Run operation button is missing");
		await act(async () => submit.click());

		for (const name of ["name", "format"]) {
			const control = container.querySelector(`[aria-label="${name}"]`);
			expect(control?.getAttribute("aria-invalid")).toBe("true");
			const errorId = control?.getAttribute("aria-describedby");
			const message = document.getElementById(errorId ?? "");
			expect(message?.textContent).toBe("Required");
			expect(message?.classList.contains("text-kumo-danger")).toBe(true);
		}
		const checkbox = container.querySelector('[role="checkbox"]');
		expect(checkbox?.getAttribute("aria-invalid")).toBe("false");
		expect(checkbox?.hasAttribute("aria-describedby")).toBe(false);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
