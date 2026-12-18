import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { Chip } from "./chip";

it("renders the interactive Chip and its dismiss control as sibling buttons", () => {
	const html = renderToStaticMarkup(
		<Chip interactive dismissible>
			Filter
		</Chip>,
	);

	expect(html).toMatch(
		/^<span[^>]*><button[^>]*>Filter<\/button><button[^>]*aria-label="Dismiss"[^>]*>.*<\/button><\/span>$/,
	);
});

it("keeps the dismiss button outside a custom Chip button", () => {
	const html = renderToStaticMarkup(
		<Chip
			interactive
			dismissible
			render={<button type="button" title="Filter" />}
		>
			Filter
		</Chip>,
	);

	expect(html).toMatch(
		/<button[^>]*title="Filter"[^>]*>Filter<\/button><button[^>]*aria-label="Dismiss"/,
	);
});
