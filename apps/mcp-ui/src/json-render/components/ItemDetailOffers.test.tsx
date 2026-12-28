// @vitest-environment happy-dom
import { StateProvider } from "@json-render/react";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { ItemDetailContent } from "./ItemDetailContent";
import { ItemDetailDialogComponent } from "./ItemDetailDialog";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// The text under the merchant name. The dialog renders in a portal on the body.
async function deliveryText(element: ReactElement): Promise<string | null> {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(<StateProvider initialState={{}}>{element}</StateProvider>);
	});
	const merchant = [...document.body.querySelectorAll("p")].find(
		(p) => p.textContent === "Example Shop",
	);
	if (!merchant) throw new Error("Offer was not rendered");
	const text = merchant.nextElementSibling?.textContent ?? null;
	await act(async () => root.unmount());
	container.remove();
	return text;
}

it.each([
	[{ deliveryDays: 3 }, "3d"],
	[{ shippingCost: 0, deliveryDays: 3 }, "Free shipping · 3d"],
	[{ shippingCost: 0 }, "Free shipping"],
	[{ shippingCost: 4.5, deliveryDays: 3 }, "+EUR 4.50 shipping · 3d"],
	[{ shippingCost: 4.5 }, "+EUR 4.50 shipping"],
	[{}, null],
])(
	"both offer views show only supplied delivery facts: %o",
	async (facts, expected) => {
		const item = {
			title: "Widget",
			offers: [
				{ merchantName: "Example Shop", price: 20, currency: "EUR", ...facts },
			],
		};
		expect(await deliveryText(<ItemDetailContent item={item} />)).toBe(
			expected,
		);
		expect(
			await deliveryText(
				<ItemDetailDialogComponent item={item} onClose={() => {}} />,
			),
		).toBe(expected);
	},
);
