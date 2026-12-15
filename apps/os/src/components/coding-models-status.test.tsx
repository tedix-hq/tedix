import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";
import { StatusBadge, type ProviderStatus } from "./coding-models-status";

it("lets keyboard users focus the status and read its detail", async () => {
	const status: ProviderStatus = {
		label: "Error",
		variant: "error",
		detail: "The scheduled connection check failed.",
	};
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<StatusBadge status={status} />
				</TooltipProvider>,
			),
		);
		const trigger = [...host.querySelectorAll<HTMLElement>("[tabindex]")].find(
			(el) => el.textContent === "Error",
		)!;
		expect(trigger.tabIndex).toBe(0);
		const description = trigger
			.getAttribute("aria-describedby")!
			.split(" ")
			.map((id) => document.getElementById(id)?.textContent)
			.join(" ");
		expect(description).toBe(status.detail);

		await act(async () => trigger.focus());
		expect(document.activeElement).toBe(trigger);
		expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
			status.detail,
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
