import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { CatalogDataTable } from "./catalog-data-table";

it("Previous steps back from the clamped page after rows shrink", () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const element = {
		type: "DataTable" as const,
		caption: "Rows",
		data: { path: "/rows" },
		columns: [{ key: "name", label: "Name" }],
		pageSize: 2,
	};
	const makeRows = (count: number) =>
		Array.from({ length: count }, (_, i) => ({ name: `Row ${i + 1}` }));
	const render = (count: number) =>
		act(() =>
			root.render(
				<CatalogDataTable element={element} rows={makeRows(count)} />,
			),
		);
	const button = (label: string) =>
		[...host.querySelectorAll("button")].find(
			(b) => b.textContent === label,
		) as HTMLButtonElement;

	try {
		render(6);
		act(() => button("Next").click());
		act(() => button("Next").click());
		expect(host.textContent).toContain("5–6 of 6");

		render(4);
		expect(host.textContent).toContain("3–4 of 4");
		act(() => button("Previous").click());
		expect(host.textContent).toContain("1–2 of 4");
	} finally {
		act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
