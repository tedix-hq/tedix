import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { toast, Toaster } from "@/components/kumo/toast";
import { WorkRequestCheck } from "./work-request-check";

const openHistoricalCheck = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: { workItems: { openHistoricalCheck } },
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const itemId = "10000000-0000-4000-8000-000000000001";
const checkId = "10000000-0000-4000-8000-000000000002";

it.each([
	{ response: { id: checkId }, href: `/work/items/${checkId}` },
	{ response: {}, href: undefined },
])(
	"confirms a Check request with response $response",
	async ({ response, href }) => {
		openHistoricalCheck.mockReset().mockResolvedValue(response);
		const client = new QueryClient();
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkRequestCheck itemId={itemId} />
						<Toaster />
					</QueryClientProvider>,
				);
			});
			await act(async () => host.querySelector("button")!.click());
			const dialog = document.querySelector('[role="alertdialog"]')!;
			const reason = dialog.querySelector("textarea")!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLTextAreaElement.prototype,
					"value",
				)!.set!.call(reason, "  Verify the delivery  ");
				reason.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => {
				const confirm = Array.from(dialog.querySelectorAll("button")).find(
					(button) => button.textContent === "Request a Check",
				);
				confirm!.click();
			});

			expect(openHistoricalCheck).toHaveBeenCalledExactlyOnceWith({
				id: itemId,
				reason: "Verify the delivery",
			});
			expect(dialog.hasAttribute("data-open")).toBe(false);
			const outlet = document.querySelector("[data-os-toast-outlet]");
			expect(outlet?.querySelector("[data-toast-title]")?.textContent).toBe(
				"Check requested",
			);
			expect(outlet?.querySelector("a")?.getAttribute("href")).toBe(href);
		} finally {
			act(() => {
				toast.dismiss();
				root.unmount();
			});
			host.remove();
			client.clear();
		}
	},
);
