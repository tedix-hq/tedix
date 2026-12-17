import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationAppearanceForm } from "./organization-appearance-form";

const update = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@/lib/api", () => ({ osApi: { organizations: { update } } }));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: {
		organizationDetail: () => ["organizationDetail"],
		operationalContext: () => ["operationalContext"],
	},
}));

it("clears Published when a colour changes and restores it after republishing", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	const publish = () =>
		act(async () => {
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Publish appearance")!
				.click();
		});
	const expectPublished = () =>
		act(async () => {
			await vi.waitFor(() => expect(host.textContent).toContain(" Published"));
		});

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationAppearanceForm
						organizationId="example"
						initialTheme={null}
					/>
				</QueryClientProvider>,
			);
		});
		await publish();
		await expectPublished();

		const accent = host.querySelector<HTMLInputElement>(
			'input[aria-label="Accent hex value"]',
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(accent, "#000080");
			accent.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(host.textContent).not.toContain(" Published");

		await publish();
		await expectPublished();
		expect(update).toHaveBeenLastCalledWith({
			organizationId: "example",
			metadata: {
				osTheme: expect.objectContaining({
					light: expect.objectContaining({ accent: "#000080" }),
				}),
			},
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
