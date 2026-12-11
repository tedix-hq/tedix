import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { DataTable } from "./data-table";

it("shares selection across layouts and sends only visible rows to bulk actions", () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const apply = vi.fn();
	const first = { id: "first", name: "First" };
	const second = { id: "second", name: "Second" };
	const render = (data: (typeof first)[]) =>
		act(() =>
			root.render(
				<DataTable
					data={data}
					columns={[{ header: "Name", accessor: "name" }]}
					selection={{
						getRowId: (row) => row.id,
						rowLabel: (row) => row.name,
						actions: (rows) => (
							<button type="button" onClick={() => apply(rows)}>
								Apply
							</button>
						),
					}}
					collectionItem={(row, _index, selectRow) => (
						<li>
							{selectRow}
							{row.name}
						</li>
					)}
				/>,
			),
		);
	const click = (selector: string) => {
		const control = container.querySelector<HTMLElement>(selector);
		expect(control).not.toBeNull();
		act(() => control!.click());
	};
	const desktopSelectAll = 'thead [aria-label="Select all rows on this page"]';
	const bulkBar = '[data-slot="data-table-bulk-bar"]';

	try {
		render([first, second]);
		expect(container.querySelector(bulkBar)).toBeNull();
		click('li [aria-label="Select First"]');
		expect(
			container
				.querySelector('tbody [aria-label="Select First"]')
				?.getAttribute("aria-checked"),
		).toBe("true");
		expect(
			container.querySelector(desktopSelectAll)?.getAttribute("aria-checked"),
		).toBe("mixed");

		click(desktopSelectAll);
		render([second]);
		click(`${bulkBar} button`);
		expect(apply).toHaveBeenCalledExactlyOnceWith([second]);

		click(`${bulkBar} button:last-child`);
		expect(container.querySelector(bulkBar)).toBeNull();
	} finally {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
