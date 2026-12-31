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
		.mockResolvedValueOnce({
			revisionId: "revision",
			operations: [{ name: "lookup", effect: "read", input: {} }],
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
		const retry = await vi.waitFor(() => {
			const error = container.querySelector('[data-slot="load-error"]');
			const button = [...(error?.querySelectorAll("button") ?? [])].find(
				(button) => button.textContent === "Try again",
			);
			if (!button) throw new Error("Retry button is missing");
			return button;
		});
		await act(async () => retry.click());
		await vi.waitFor(() => {
			expect(container.textContent).toContain("Lookup");
		});
		expect(listOperations.mock.lastCall?.[0]).toEqual({
			workspaceId: "workspace",
			gadgetId: "app",
		});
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
		await act(async () => button(dialog()!, "Run")!.click());

		await vi.waitFor(() => {
			expect(dialog()).toBeNull();
			expect(button(container, "Review and run")?.disabled).toBe(true);
		});
		expect(warn).toHaveBeenCalled();

		await act(async () => reload.resolve(latest));
		await vi.waitFor(() => {
			expect(container.textContent).toContain("Updated operation");
			expect(button(container, "Run")?.disabled).toBe(false);
		});
		expect(invokeOperation).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

it("associates required field errors with the invalid controls", async () => {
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
			expect(message?.textContent).toMatch(/required/i);
		}
		const checkbox = container.querySelector('[role="checkbox"]');
		expect(checkbox?.getAttribute("aria-invalid")).not.toBe("true");
		expect(checkbox?.hasAttribute("aria-describedby")).toBe(false);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
