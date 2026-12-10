import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	listOperations: vi.fn(),
	open: vi.fn(),
	invokeOperation: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osAppRuntime: {
			listOperations: api.listOperations,
			open: api.open,
			invokeOperation: api.invokeOperation,
		},
		osWorkspaces: { gadgets: {}, workspaces: {}, outputs: {} },
	},
}));

import { AppOperationsList } from "./app-operations-list";
import { canvasWorkpieceModeOptions } from "./canvas-workpiece-tabs";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const workspaceId = "11111111-1111-4111-8111-111111111111";
const gadgetId = "22222222-2222-4222-8222-222222222222";

afterEach(() => {
	document.body.replaceChildren();
	vi.clearAllMocks();
});

describe("AppOperationsList", () => {
	it("shows each operation with its effect label, Output slot and input fields", async () => {
		api.listOperations.mockResolvedValue({
			revisionId: "33333333-3333-4333-8333-333333333333",
			operations: [
				{
					name: "addNote",
					description: "Save a note",
					effect: "write",
					outputSlot: "notes",
					input: {
						type: "object",
						properties: { text: { type: "string" } },
						required: ["text"],
					},
				},
				{
					name: "wipe",
					description: "Remove everything",
					effect: "destructive",
					input: { type: "object" },
				},
			],
		});
		const host = document.createElement("div");
		document.body.append(host);
		await act(async () => {
			createRoot(host).render(
				<QueryClientProvider
					client={
						new QueryClient({ defaultOptions: { queries: { retry: false } } })
					}
				>
					<AppOperationsList workspaceId={workspaceId} gadgetId={gadgetId} />
				</QueryClientProvider>,
			);
		});
		for (let i = 0; i < 50 && !host.textContent?.includes("wipe"); i++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		const text = host.textContent ?? "";
		expect(api.listOperations).toHaveBeenCalledWith(
			{ workspaceId, gadgetId },
			expect.anything(),
		);
		expect(text).toContain("addNote");
		expect(text).toContain("Writes");
		expect(text).toContain("Output: notes");
		expect(text).toContain("text (string, required)");
		expect(text).toContain("Destroys");
		expect(text).toContain("No input");
	});

	it("adds the Operations tab only for a runtime app", () => {
		const doc = { type: "gadget", id: gadgetId } as const;
		const values = (showOperations: boolean) =>
			canvasWorkpieceModeOptions(
				doc,
				undefined,
				0,
				"workpiece",
				undefined,
				false,
				showOperations,
			).map((option) => option.value);
		expect(values(true)).toContain("operations");
		expect(values(false)).not.toContain("operations");
	});

	const revisionId = "33333333-3333-4333-8333-333333333333";
	const listed = (effect: "read" | "write" | "destructive") => ({
		revisionId,
		operations: [
			{
				name: "count",
				description: "Count things",
				effect,
				input: {
					type: "object",
					properties: {
						status: { type: "string", enum: ["open", "done"] },
						limit: { type: "integer" },
					},
					required: ["limit"],
				},
			},
		],
	});

	async function render() {
		const host = document.createElement("div");
		document.body.append(host);
		await act(async () => {
			createRoot(host).render(
				<QueryClientProvider
					client={
						new QueryClient({ defaultOptions: { queries: { retry: false } } })
					}
				>
					<AppOperationsList workspaceId={workspaceId} gadgetId={gadgetId} />
				</QueryClientProvider>,
			);
		});
		return host;
	}
	async function settle(until: () => boolean) {
		for (let i = 0; i < 50 && !until(); i++)
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
	}
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(element) => element.textContent?.trim() === label,
		);
	async function click(element: Element | undefined) {
		await act(async () => {
			element?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
	}
	async function typeInto(label: string, value: string) {
		const input = document.querySelector<HTMLInputElement>(
			`[aria-label="${label}"]`,
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}
	async function openRunForm(host: HTMLElement) {
		await settle(() => host.textContent?.includes("count") === true);
		await click(button("Run"));
	}

	it("runs a read operation with the typed input and shows its result", async () => {
		api.listOperations.mockResolvedValue(listed("read"));
		api.open.mockResolvedValue({ session: "signed", revisionId });
		api.invokeOperation.mockResolvedValue({ result: { count: 4 } });
		const host = await render();
		await openRunForm(host);
		await typeInto("limit", "5");
		await click(button("Run operation"));
		await settle(() => host.textContent?.includes("Result") === true);
		expect(api.invokeOperation).toHaveBeenCalledWith({
			workspaceId,
			gadgetId,
			session: "signed",
			name: "count",
			input: { limit: 5 },
		});
		expect(host.textContent).toContain("count");
		expect(host.textContent).toContain("4");
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
	});

	it("names the fields it cannot send and does not call the app", async () => {
		api.listOperations.mockResolvedValue(listed("read"));
		const host = await render();
		await openRunForm(host);
		await click(button("Run operation"));
		expect(host.textContent).toContain("Required");
		await typeInto("limit", "2.5");
		await click(button("Run operation"));
		expect(host.textContent).toContain("Enter a whole number");
		expect(api.open).not.toHaveBeenCalled();
		expect(api.invokeOperation).not.toHaveBeenCalled();
	});

	it("shows the app's refusal of input that fails its schema", async () => {
		api.listOperations.mockResolvedValue(listed("read"));
		api.open.mockResolvedValue({ session: "signed", revisionId });
		api.invokeOperation.mockRejectedValue(
			Object.assign(
				new Error("App operation input does not match its schema"),
				{ code: "BAD_REQUEST" },
			),
		);
		const host = await render();
		await openRunForm(host);
		await typeInto("limit", "-1");
		await click(button("Run operation"));
		await settle(() => host.textContent?.includes("rejected") === true);
		expect(host.textContent).toContain(
			"The app rejected this input: App operation input does not match its schema",
		);
	});

	it.each(["write", "destructive"] as const)(
		"asks before running a %s operation and runs it only once confirmed",
		async (effect) => {
			api.listOperations.mockResolvedValue(listed(effect));
			api.open.mockResolvedValue({ session: "signed", revisionId });
			api.invokeOperation.mockResolvedValue({ result: { count: 1 } });
			const host = await render();
			await openRunForm(host);
			await typeInto("limit", "3");
			await click(button("Review and run"));
			await settle(
				() => document.querySelector('[role="alertdialog"]') !== null,
			);
			expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
			expect(api.open).not.toHaveBeenCalled();
			expect(api.invokeOperation).not.toHaveBeenCalled();
			await click(
				[
					...document.querySelectorAll<HTMLButtonElement>(
						'[role="alertdialog"] button',
					),
				].find((element) => element.textContent?.trim() === "Run"),
			);
			await settle(() => api.invokeOperation.mock.calls.length > 0);
			expect(api.invokeOperation).toHaveBeenCalledTimes(1);
			expect(api.invokeOperation.mock.calls[0]![0]).toMatchObject({
				name: "count",
				input: { limit: 3 },
			});
		},
	);

	it("refuses to run against a revision other than the one listed", async () => {
		api.listOperations.mockResolvedValue(listed("read"));
		api.open.mockResolvedValue({
			session: "signed",
			revisionId: "44444444-4444-4444-8444-444444444444",
		});
		const host = await render();
		await openRunForm(host);
		await typeInto("limit", "1");
		await click(button("Run operation"));
		await settle(() => host.textContent?.includes("changed") === true);
		expect(host.textContent).toContain("This app changed");
		expect(api.invokeOperation).not.toHaveBeenCalled();
	});
});
