import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { DefaultCompareTable } from "./default-compare-table";

it("shows Best Price on the cheapest priced item and a dash on the unpriced item", () => {
	const html = renderToStaticMarkup(
		<DefaultCompareTable
			items={[
				{ id: "ten", title: "Ten", price: { amount: 10, currency: "USD" } },
				{
					id: "twenty",
					title: "Twenty",
					price: { amount: 20, currency: "USD" },
				},
				{ id: "unpriced", title: "Unpriced" },
			]}
			currency="USD"
			locale="en-US"
		/>,
	);
	const priceRow = html.split(">Price</td>")[1]?.split("</tr>")[0];

	expect(priceRow).toMatch(
		/^<td[^>]*>\$10\.00<div[^>]*>Best Price<\/div><\/td><td[^>]*>\$20\.00<\/td><td[^>]*>—<\/td>$/,
	);
});
