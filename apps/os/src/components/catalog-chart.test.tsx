import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { CatalogSvgChart, formatCategoryLabel, ISO_DAY } from "./catalog-chart";

it("formats ISO days and passes other category labels through the original chart exports", () => {
	expect(ISO_DAY.test("2026-11-28")).toBe(true);
	expect(ISO_DAY.test("Nov 28")).toBe(false);
	expect(formatCategoryLabel("2026-11-28")).toBe("Nov 28");
	expect(formatCategoryLabel("2026-13-28")).toBe("2026-13-28");
	expect(formatCategoryLabel("Other")).toBe("Other");
});

it("renders fractional axis ticks and both forms of date labels", () => {
	const chart = document.createElement("template");
	chart.innerHTML = renderToStaticMarkup(
		<CatalogSvgChart
			label="Daily readings"
			categories={["2026-11-28", "Other"]}
			series={[{ name: "Reading", values: [-0.5, 1.5] }]}
		/>,
	);

	expect(
		Array.from(
			chart.content.querySelectorAll("svg text"),
			(label) => label.textContent,
		),
	).toEqual(["-0.5", "0", "0.5", "1", "1.5", "Nov 28", "Other"]);
	expect(
		chart.content
			.querySelector('[role="graphics-symbol"]')
			?.getAttribute("aria-label"),
	).toBe("Sat, Nov 28, 2026: Reading -0.5");
});
