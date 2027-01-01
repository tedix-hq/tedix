import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	ChatCorrectionDraft,
	WorkspaceChatCorrection,
} from "./workspace-chat-correction";

const { correctionRecipients, sendCorrection } = vi.hoisted(() => ({
	correctionRecipients: vi.fn(),
	sendCorrection: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	osApi: {
		osWorkspaces: { conversations: { correctionRecipients, sendCorrection } },
	},
}));

it("requires a person to choose and send a prepared correction and reuses its request on reopen", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const person = { id: "alex", name: "Alex", email: "alex@example.test" };
	correctionRecipients.mockResolvedValue({ people: [person] });
	sendCorrection.mockResolvedValue({ delivered: true });
	const draft = {
		id: crypto.randomUUID(),
		workspaceId: "workspace",
		turnId: "turn",
		outputId: crypto.randomUUID(),
		note: "The current sheet includes two more responses.",
	};
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	onTestFinished(() => {
		act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	});
	const mount = (key: string) =>
		act(async () => {
			root.render(
				<ChatCorrectionDraft.Provider value={draft}>
					<WorkspaceChatCorrection
						key={key}
						workspaceId={draft.workspaceId}
						turnId={draft.turnId}
					/>
				</ChatCorrectionDraft.Provider>,
			);
		});
	const dialog = () => document.querySelector('[role="dialog"]')!;
	const button = (label: string) =>
		Array.from(dialog().querySelectorAll("button")).find(
			(item) => item.textContent === label,
		)!;
	for (const key of ["first", "reopened"]) {
		await mount(key);
		expect(dialog().querySelector("textarea")?.value).toBe(draft.note);
		expect(button("Send correction").disabled).toBe(true);
		const previousSends = sendCorrection.mock.calls.length;
		const input = dialog().querySelectorAll("input")[1]!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, "Alex");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Find eligible people").click());
		expect(correctionRecipients).toHaveBeenLastCalledWith({
			workspaceId: draft.workspaceId,
			turnId: draft.turnId,
			outputId: draft.outputId,
			query: "Alex",
		});
		await act(async () => button("Alex (alex@example.test)").click());
		expect(sendCorrection).toHaveBeenCalledTimes(previousSends);
		await act(async () => button("Send correction").click());
		expect(dialog().textContent).toContain("Delivered to Alex");
	}
	expect(sendCorrection.mock.calls).toEqual(
		Array.from({ length: 2 }, () => [
			{
				workspaceId: draft.workspaceId,
				turnId: draft.turnId,
				outputId: draft.outputId,
				note: draft.note,
				recipientId: person.id,
				requestId: draft.id,
			},
		]),
	);
});
