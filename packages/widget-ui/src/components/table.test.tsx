import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { DataTable } from "./table";

it("renders structured key-accessor values as JSON with a fallback for circular data", () => {
	const circular = { self: {} };
	circular.self = circular;

	const html = renderToStaticMarkup(
		<DataTable
			columns={[{ header: "Value", accessor: "value" }]}
			data={[{ value: { a: 1 } }, { value: [1, 2] }, { value: circular }]}
		/>,
	);

	expect(html).toContain(">{&quot;a&quot;:1}</td>");
	expect(html).toContain(">[1,2]</td>");
	expect(html).toContain(">[object Object]</td>");
});
