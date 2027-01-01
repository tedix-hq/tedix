import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { ChatApproval } from "@/lib/workspace-chat-state";

const outputs = vi.hoisted(() => ({
	get: vi.fn(),
	archive: vi.fn(),
	history: vi.fn(),
	revise: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { outputs, gadgets: {}, resources: {} } },
}));

import { ReplyApprovalActions } from "./workspace-chat-reply-actions";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	for (const fn of Object.values(outputs)) fn.mockReset();
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

function applied(
	approvalId: string,
	title: string,
	outputId: string,
	revision: number,
): ChatApproval {
	return {
		approvalId,
		stepId: `s-${approvalId}`,
		title: revision === 1 ? "Creating a new output" : "Saving a sheet revision",
		reason: "Policy requires a person.",
		target: { id: outputId, title },
		decision: "approve",
		execution: { status: "applied", output: { outputId, revision } },
	} as ChatApproval;
}

function render(approvals: ChatApproval[], undoneChanges?: string[]) {
	act(() =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<ReplyApprovalActions
					approvals={approvals}
					turnId="t1"
					undoneChanges={undoneChanges}
					approvingAll={false}
					onApproveAll={() => {}}
				/>
			</QueryClientProvider>,
		),
	);
}

const button = (text: string) =>
	[...host.querySelectorAll("button")].find(
		(item) => item.textContent === text,
	);

async function settle() {
	for (let i = 0; i < 10; i++) await act(async () => {});
}

describe("Undo all from this reply", () => {
	it("leaves a file alone when it changed again since", async () => {
		outputs.get.mockResolvedValue({
			output: { id: "plan", status: "active" },
			currentRevision: { id: "plan-7", revision: 7 },
		});
		render([applied("a2", "Plan", "plan", 5)]);
		act(() => button("Changes from this reply")!.click());
		expect(host.querySelector('a[href="/outputs/plan"]')?.textContent).toBe(
			"Plan",
		);
		const undo = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Undo Plan"]',
		);
		act(() => undo!.click());
		await settle();
		expect(outputs.revise).not.toHaveBeenCalled();
		expect(outputs.archive).not.toHaveBeenCalled();
		expect(host.textContent).toContain(
			"Undid 0 of 1 changes. Plan was not undone: it changed again since this reply (saved version 5; current version 7).",
		);
	});

	it("offers no second undo for a change the chat keeps as undone", () => {
		render([applied("a1", "Notes", "notes", 1)], ["a1"]);
		act(() => button("Changes from this reply")!.click());
		expect(host.textContent).toContain("Undone");
		expect(host.querySelector('button[aria-label="Undo Notes"]')).toBeNull();
	});

	it("restores adjacent selected versions together without touching another file", async () => {
		const content = { kind: "document", blocks: [] };
		outputs.get.mockResolvedValue({
			output: { title: "Plan", status: "active" },
			currentRevision: { id: "plan-5", revision: 5 },
		});
		outputs.history.mockResolvedValue({
			revisions: [{ revision: 3, content }],
		});
		render([
			applied("a1", "Plan", "plan", 5),
			applied("a2", "Forecast", "forecast", 2),
			applied("a3", "Plan", "plan", 4),
		]);
		act(() => button("Changes from this reply")!.click());
		act(() =>
			host
				.querySelector<HTMLElement>('[aria-label="Select Forecast to undo"]')!
				.click(),
		);
		act(() => button("Undo selected (2)")!.click());
		await settle();
		expect(outputs.get.mock.calls).toEqual([[{ outputId: "plan" }]]);
		expect(outputs.history.mock.calls).toEqual([
			[{ outputId: "plan", revision: 3 }],
		]);
		expect(outputs.revise).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				outputId: "plan",
				content,
				expectedRevisionId: "plan-5",
			}),
		);
		expect(host.textContent).toContain("Undid 2 changes.");
	});
});
