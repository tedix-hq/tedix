import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { MoveProposalCard } from "./workspace-chat-move-card";
vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/os-query-options", () => ({ osQuery: {}, osQueryKeys: {} }));
vi.mock("@/components/chat-move-dialog", () => ({
	moveChat: vi.fn(),
	useAfterChatMove: () => vi.fn(),
}));
(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("moves or declines only on the person's click, and says who will see a private chat", () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const onMove = vi.fn();
	const onDecline = vi.fn();
	try {
		act(() =>
			root.render(
				<MoveProposalCard
					targetName="Engineering"
					reason="This looks like Engineering work: it is about the runner."
					visibilityNotice="Members of the destination workspace will be able to see this chat."
					busy={false}
					error={null}
					onMove={onMove}
					onDecline={onDecline}
				/>,
			),
		);
		expect(host.textContent).toContain("Move this chat to Engineering?");
		expect(host.textContent).toContain("it is about the runner");
		expect(host.textContent).toContain("will be able to see this chat");
		expect(onMove).not.toHaveBeenCalled();
		expect(onDecline).not.toHaveBeenCalled();
		act(() =>
			host
				.querySelector<HTMLElement>(
					'[data-testid="workspace-chat-move-decline"]',
				)
				?.click(),
		);
		expect(onDecline).toHaveBeenCalledTimes(1);
		expect(onMove).not.toHaveBeenCalled();
		act(() =>
			host
				.querySelector<HTMLElement>(
					'[data-testid="workspace-chat-move-accept"]',
				)
				?.click(),
		);
		expect(onMove).toHaveBeenCalledTimes(1);
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});
