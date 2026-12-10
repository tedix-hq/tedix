import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { CostChip } from "./cost-chip";

it("prints tokens and refuses a price when none resolved", () => {
	const html = renderToStaticMarkup(
		<CostChip
			reading={{ kind: "unpriced", tokens: 1234 }}
			subject="Model cost for this run"
		/>,
	);
	expect(html).toContain("price unknown");
	expect(html).toContain("1,234");
	expect(html).not.toContain("$0");
});
