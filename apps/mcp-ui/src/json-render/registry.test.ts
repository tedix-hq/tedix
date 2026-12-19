import { createStateStore } from "@json-render/core";
import { expect, it } from "vite-plus/test";
import { buildTedixActionHandlers } from "./handler-utils";

it("runs the registered state actions against the renderer's current store", async () => {
	const first = { name: "Item 2" };
	const second = { name: "Item 10" };
	const allItems = [second, { name: "Other" }, first];
	const store = createStateStore({ allItems });
	const actions = buildTedixActionHandlers(store);

	await actions.filter!({ field: "name", value: " item " });
	await actions.sort!({ field: "name" });
	await actions.selectItem!({ index: 0 });

	expect(store.getSnapshot()).toEqual({
		allItems,
		items: [first, second],
		selectedItem: first,
	});
});
