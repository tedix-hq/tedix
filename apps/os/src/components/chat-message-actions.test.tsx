import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { ChatMessageActions } from "./chat-message-actions";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function mount(props: Parameters<typeof ChatMessageActions>[0]) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	act(() => root.render(<ChatMessageActions {...props} />));
	return { host, unmount: () => act(() => root.unmount()) };
}

describe("ChatMessageActions Regenerate", () => {
	it("calls the send handler once when clicked", () => {
		const onRegenerate = vi.fn();
		const view = mount({ content: "Answer", latest: true, onRegenerate });
		const button = view.host.querySelector<HTMLButtonElement>(
			'button[aria-label="Regenerate"]',
		);
		expect(button).not.toBeNull();
		act(() => button?.click());
		expect(onRegenerate).toHaveBeenCalledTimes(1);
		view.unmount();
	});

	it("is disabled while a run is active", () => {
		const onRegenerate = vi.fn();
		const view = mount({
			content: "Answer",
			latest: true,
			onRegenerate,
			regenerateDisabled: true,
		});
		const button = view.host.querySelector<HTMLButtonElement>(
			'button[aria-label="Regenerate"]',
		);
		expect(button?.disabled).toBe(true);
		act(() => button?.click());
		expect(onRegenerate).not.toHaveBeenCalled();
		view.unmount();
	});

	it("is absent when no handler is given (non-latest messages)", () => {
		const view = mount({ content: "Answer" });
		expect(view.host.querySelector('button[aria-label="Regenerate"]')).toBeNull();
		view.unmount();
	});
});
