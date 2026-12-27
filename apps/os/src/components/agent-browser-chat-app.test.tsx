import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { AgentBrowserChatApp } from "./agent-browser-chat-app";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("retries opening the workspace and shows the reply after a failed poll", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const workspace = {
		workspaceId: crypto.randomUUID(),
		workspaceName: "Test workspace",
	};
	const conversationId = crypto.randomUUID();
	const reply = "The reply arrived.";
	const fetchChat = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(new Response(null, { status: 503 }))
		.mockResolvedValueOnce(Response.json({ ...workspace, turn: null }))
		.mockImplementationOnce(async (_url, init) => {
			const { turnId } = JSON.parse(String(init?.body));
			return Response.json({
				conversationId,
				turnId,
				status: "running",
				reply: null,
				model: null,
			});
		})
		.mockResolvedValueOnce(new Response(null, { status: 503 }))
		.mockImplementationOnce(async (url) =>
			Response.json({
				...workspace,
				turn: {
					conversationId,
					turnId: new URL(String(url)).searchParams.get("turnId"),
					status: "finished",
					reply,
					model: null,
				},
			}),
		);
	vi.stubGlobal("fetch", fetchChat);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);

	try {
		act(() => root.render(<AgentBrowserChatApp />));
		expect(
			container.querySelector('[role="status"]')?.getAttribute("aria-label"),
		).toBe("Opening the test workspace");
		await act(async () => {});
		expect(container.querySelector('[role="alert"]')?.textContent).toBe(
			"The test workspace could not be opened.",
		);
		const retry = container.querySelector("button")!;
		expect(retry.textContent).toBe("Try again");
		await act(async () => retry.click());
		expect(container.querySelector('[role="alert"]')).toBeNull();

		const message = container.querySelector("textarea")!;
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(message, "Hello");
			message.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => container.querySelector("button")!.click());
		expect(container.querySelector('[role="status"]')?.textContent).toBe(
			"Waiting for reply",
		);

		await act(async () => vi.advanceTimersByTimeAsync(2000));
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			"Retrying",
		);
		await act(async () => vi.advanceTimersByTimeAsync(2000));
		expect(
			container.querySelector('[data-testid="agent-chat-reply"]')?.textContent,
		).toBe(reply);
		expect(container.querySelector('[role="alert"]')).toBeNull();
		await act(async () => vi.advanceTimersByTimeAsync(2000));
		expect(fetchChat).toHaveBeenCalledTimes(5);
	} finally {
		act(() => root.unmount());
		container.remove();
	}
});
