import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationInboundClientForm } from "./organization-inbound-client-form";

it("disables Add for a whitespace server ID or a past optional expiry", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const onAdd = vi.fn();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));

	function fill(label: string, value: string) {
		const input = host.querySelector<HTMLInputElement>(
			`input[aria-label="${label}"]`,
		)!;
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}

	try {
		await act(async () =>
			root.render(
				<OrganizationInboundClientForm
					servers={[]}
					initialServerId=""
					disabled={false}
					onAdd={onAdd}
				/>,
			),
		);
		const add = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Add to the list",
		)!;
		await act(async () => {
			fill("App ID or address", "https://app.example/client.json");
			fill("Connects through", "   ");
		});
		expect(add.disabled).toBe(true);

		await act(async () => fill("Connects through", " server "));
		expect(add.disabled).toBe(false);

		const picker = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Allow until"]',
		)!;
		await act(async () => picker.click());
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[data-day="2026-12-14"] button')!
				.click(),
		);
		expect(add.disabled).toBe(true);

		await act(async () => picker.click());
		await act(async () =>
			document
				.querySelector<HTMLButtonElement>('[data-day="2026-12-16"] button')!
				.click(),
		);
		expect(add.disabled).toBe(false);
		await act(async () => add.click());
		expect(onAdd).toHaveBeenCalledExactlyOnceWith({
			clientId: "https://app.example/client.json",
			mcpServerId: "server",
			expiresAt: "2026-12-16T23:59:59.000Z",
		});
	} finally {
		act(() => root.unmount());
		host.remove();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	}
});
