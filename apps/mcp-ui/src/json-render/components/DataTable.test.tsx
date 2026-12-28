// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { DataTableComponent } from "./DataTable";

let node: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	node = document.createElement("div");
	document.body.appendChild(node);
	root = createRoot(node);
});

afterEach(async () => {
	await act(async () => root.unmount());
	node.remove();
	vi.unstubAllGlobals();
});

const show = (count: number) =>
	act(async () =>
		root.render(
			<DataTableComponent
				columns={[{ field: "id", header: "ID" }]}
				data={Array.from({ length: count }, (_, i) => ({ id: `row-${i}` }))}
			/>,
		),
	);
const cells = () =>
	[...node.querySelectorAll("tbody td")].map((cell) => cell.textContent);
const button = (label: string) =>
	[...node.querySelectorAll("button")].find((item) =>
		item.textContent?.includes(label),
	);
const press = (label: string) => act(async () => button(label)?.click());

it("shows remaining rows when an update removes the current page", async () => {
	await show(60);
	await press("Next");
	await press("Next");
	expect(node.textContent).toContain("Page 3 of 3 (60 rows)");

	await show(8);
	expect(cells()).toEqual(Array.from({ length: 8 }, (_, i) => `row-${i}`));
	expect(button("Next")).toBeUndefined();

	await show(60);
	expect(node.textContent).toContain("Page 3 of 3 (60 rows)");
	expect(cells()[0]).toBe("row-50");
	expect(button("Next")?.disabled).toBe(true);

	// Prev steps back from the page on screen, not from the removed one.
	await show(40);
	expect(node.textContent).toContain("Page 2 of 2 (40 rows)");
	expect(cells()[0]).toBe("row-25");
	await press("Prev");
	expect(node.textContent).toContain("Page 1 of 2 (40 rows)");
	expect(cells()[0]).toBe("row-0");
	expect(button("Prev")?.disabled).toBe(true);

	await show(0);
	expect(cells()).toEqual(["No data"]);
});
