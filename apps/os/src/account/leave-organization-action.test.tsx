import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { LeaveOrganizationAction } from "./leave-organization-action";

const leaveMembership = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ osApi: { organizations: { leaveMembership } } }));

it.each(["ready", "last_owner"] as const)(
	"shows a cancellable confirmation and honors the %s preview",
	async (status) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		const container = document.body.appendChild(document.createElement("div"));
		const root = createRoot(container);
		const client = new QueryClient();
		const onLeft = vi.fn();
		leaveMembership.mockReset().mockResolvedValue({ status });

		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<LeaveOrganizationAction
							organizationId="acme"
							organizationName="Acme Studio"
							organizationSlug="acme-studio"
							onLeft={onLeft}
						/>
					</QueryClientProvider>,
				),
			);
			await act(async () =>
				container
					.querySelector('button[aria-label="More actions for Acme Studio"]')!
					.dispatchEvent(
						new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
					),
			);
			expect(leaveMembership).not.toHaveBeenCalled();
			await act(async () =>
				document.querySelector<HTMLElement>('[role="menuitem"]')!.click(),
			);
			await act(async () => vi.advanceTimersByTimeAsync(0));

			const dialog = document.querySelector('[role="alertdialog"]');
			expect(dialog?.textContent).toContain("Leave Acme Studio?");
			expect(dialog?.textContent).toContain(
				status === "ready" ? "lose access" : "You’re the last owner",
			);
			const buttons = [...(dialog?.querySelectorAll("button") ?? [])];
			const confirm = buttons.find(
				(button) => button.textContent === "Leave organization",
			);
			expect(confirm?.disabled).toBe(status === "last_owner");
			const cancel = buttons.find(
				(button) =>
					button.textContent === (status === "ready" ? "Cancel" : "Close"),
			);
			expect(cancel).toBeDefined();
			await act(async () => cancel?.click());
			expect(leaveMembership.mock.calls).toEqual([
				[{ organizationId: "acme", confirmed: false }],
			]);
			expect(onLeft).not.toHaveBeenCalled();
		} finally {
			await act(async () => root.unmount());
			container.remove();
			client.clear();
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	},
);
