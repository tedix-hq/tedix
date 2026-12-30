import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { WaitingApproval } from "@/lib/workspace-chat-state";
import { approvalPreview } from "./workspace-chat-approval-preview";
import { ApprovalTray } from "./workspace-chat-approval-tray";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

function proposal(
	approvalId: string,
	title: string,
	target: string,
): WaitingApproval {
	return {
		approvalId,
		conversationId: "here",
		stepId: `s-${approvalId}`,
		title,
		reason: "approval_pending",
		requestedAt: "2026-11-18T10:00:00.000Z",
		decision: null,
		input: { title: target },
	};
}

type Props = ComponentProps<typeof ApprovalTray>;

async function render(approvals: WaitingApproval[]) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const onDecide = vi.fn<Props["onDecide"]>();
	const onDecideAll = vi.fn<Props["onDecideAll"]>();
	const update = (waiting: WaitingApproval[], props: Partial<Props> = {}) =>
		act(async () =>
			root.render(
				<ApprovalTray
					approvals={waiting}
					conversationId="here"
					run={null}
					notice={null}
					onDecide={onDecide}
					onDecideAll={onDecideAll}
					onDismissNotice={vi.fn()}
					onOpenConversation={vi.fn()}
					{...props}
				/>,
			),
		);
	await update(approvals);
	return { onDecide, onDecideAll, update };
}

const button = (name: string) =>
	Array.from(host.querySelectorAll("button")).find(
		(el) => el.getAttribute("aria-label") === name || el.textContent === name,
	);

describe("ApprovalTray", () => {
	it("keeps the next subject focused when the middle request disappears", async () => {
		const requests = ["Budget", "Forecast", "Plan"].map((title) =>
			proposal(title, "Creating a new output", title),
		);
		const { update, onDecide, onDecideAll } = await render(requests);
		await act(() => button("Approve creating Forecast")!.focus());
		await update(
			requests.filter((request) => request.approvalId !== "Forecast"),
		);
		expect(document.activeElement?.getAttribute("href")).toBe("#approval-Plan");
		expect(onDecide).not.toHaveBeenCalled();
		expect(onDecideAll).not.toHaveBeenCalled();
	});

	it("only returns to the composer when the emptying tray owned focus", async () => {
		const requests = [proposal("a1", "Creating an output", "Plan")];
		const { update } = await render(requests);
		const composer = document.createElement("textarea");
		host.append(composer);
		composer.value = "unfinished message";
		const onFocusComposer = vi.fn(() => composer.focus());
		composer.focus();
		await update([], { onFocusComposer });
		await update(requests, { onFocusComposer });
		expect(document.activeElement).toBe(composer);
		expect(onFocusComposer).not.toHaveBeenCalled();
		await act(() => button("Deny creating Plan")!.focus());
		await update([], { onFocusComposer });
		expect(onFocusComposer).toHaveBeenCalledOnce();
		expect(document.activeElement).toBe(composer);
		expect(composer.value).toBe("unfinished message");
	});

	it("approves everything still open with Approve all, oldest first", async () => {
		const { onDecideAll, onDecide } = await render([
			proposal("a1", "Creating a new output", "Budget"),
			proposal("a2", "Creating a new output", "Forecast"),
			proposal("a3", "Filing a Work Item", "Fix the tab"),
		]);
		await act(async () => button("Deny creating Forecast")?.click());
		expect(onDecide).toHaveBeenCalledWith("a2", "deny");
		await act(async () => button("Approve all")?.click());
		expect(onDecideAll).toHaveBeenCalledWith(["a1", "a3"], "approve");
		expect(button("Approve all")?.disabled).toBe(true);
		expect(button("Deny all")?.disabled).toBe(true);
	});

	it("offers one Approve all when a single group waits", async () => {
		await render([
			proposal("a1", "Creating a new output", "Budget"),
			proposal("a2", "Creating a new output", "Forecast"),
		]);
		expect(
			Array.from(host.querySelectorAll("button")).filter(
				(el) => el.textContent === "Approve all",
			),
		).toHaveLength(1);
	});

	it("shows what each priorities change does, also when several wait", async () => {
		const change = (approvalId: string, text: string, replace: boolean) => ({
			...proposal(approvalId, "Saving your current priorities", ""),
			conversationId: "elsewhere",
			input: { text, replace },
		});
		await render([
			change("a1", "Finish the catalogue\nReply in a day", false),
			change("a2", "1\n2\n3\n4\n5", true),
			change("a3", "", true),
		]);
		const rows = Array.from(
			host.querySelectorAll(".workspace-chat-tray-row"),
			(row) => row.textContent,
		);
		expect(rows).toHaveLength(3);
		expect(rows[0]).toContain(
			"Add to saved priorities:Finish the catalogue\nReply in a day",
		);
		expect(rows[1]).toContain(
			"Replace all saved priorities with:1\n2\n3\n4\n… and 1 more line",
		);
		expect(rows[2]).toContain("Remove all saved priorities");
	});

	it("spells out a routing change, a new rule and the text a support request sends", async () => {
		const change = (approvalId: string, input: unknown) => ({
			...proposal(approvalId, "Changing settings", ""),
			conversationId: "elsewhere",
			input,
		});
		await render([
			change("a1", { scope: "organization", mode: "economy" }),
			change("a2", {
				title: "Sign-in loops",
				expected: "It opens",
				actual: "It returns",
				observedAt: "2026-11-01T00:00:00.000Z",
			}),
			change("a3", {
				action: "create",
				scope: "organization",
				text: "Show prices with two decimals.",
			}),
		]);
		const rows = Array.from(
			host.querySelectorAll(".workspace-chat-tray-row"),
			(row) => row.textContent,
		);
		expect(rows[0]).toContain(
			"Set the routing mode of the organization:Mode: economy",
		);
		expect(rows[1]).toContain(
			"Send this to Tedix Support:Title: Sign-in loops\nExpected: It opens\nWhat happened: It returns",
		);
		expect(rows[2]).toContain(
			"Add a team rule for everyone:Show prices with two decimals.",
		);
	});
});

it("shows recipients and changes beyond the former preview cutoff", () => {
	const body = "a".repeat(2200) + "final condition";
	const mail = approvalPreview({
		tool: "send_email",
		args: {
			to: "team@example.org",
			bcc: ["review@example.org"],
			subject: "Plan",
			attachments: [{ fileName: "plan.pdf", content: "raw-bytes" }],
			body,
		},
	});
	expect(mail).toContain("review@example.org");
	expect(mail).toContain("final condition");
	expect(mail).toContain("plan.pdf");
	expect(mail).not.toContain("raw-bytes");
	expect(
		approvalPreview({
			cells: Array.from({ length: 7 }, (_, i) => [
				i === 6 ? "last change" : "value",
			]),
		}),
	).toContain("last change");
});
