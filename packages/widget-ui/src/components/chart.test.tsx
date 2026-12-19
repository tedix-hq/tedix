import { type ComponentPropsWithoutRef, forwardRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ResponsiveContainer } from "recharts";
import { expect, it, vi } from "vite-plus/test";
import { ChartContainer } from "./chart";
import { ChartTooltipContent } from "./chart-tooltip";

vi.mock(import("recharts"), async (importOriginal) => ({
	...(await importOriginal()),
	ResponsiveContainer: forwardRef<
		HTMLDivElement,
		ComponentPropsWithoutRef<typeof ResponsiveContainer>
	>(({ children }) => children),
}));

it("renders zero inside the styled value span", () => {
	const html = renderToStaticMarkup(
		<ChartContainer config={{}}>
			<ChartTooltipContent active payload={[{ dataKey: "count", value: 0 }]} />
		</ChartContainer>,
	);

	expect(html).toMatch(/<span class="[^"]*\btabular-nums\b[^"]*">0<\/span>/);
});

it("calls the formatter for an unnamed series", () => {
	const item = { dataKey: "count", value: 0, payload: { count: 0 } };
	const formatter = vi.fn(() => "Formatted value");
	const html = renderToStaticMarkup(
		<ChartContainer config={{}}>
			<ChartTooltipContent active payload={[item]} formatter={formatter} />
		</ChartContainer>,
	);

	expect(formatter).toHaveBeenCalledExactlyOnceWith(
		0,
		"",
		item,
		0,
		item.payload,
	);
	expect(html).toContain("Formatted value");
});
