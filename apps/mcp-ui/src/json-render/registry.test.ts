import { createStateStore } from "@json-render/core";
import { LAYOUT_CATALOG_COMPONENTS } from "@tedix/api-contract/generated/layout-catalog-prompt";
import { GENERATED_REPLY_ACTIONS } from "@tedix/api-contract/utils/generated-reply-spec";
import { expect, it } from "vite-plus/test";
import { tedixCatalog } from "./catalog";
import { buildTedixActionHandlers } from "./handler-utils";

it("keeps reply validation aligned with installed catalog and built-in actions", () => {
	expect([...LAYOUT_CATALOG_COMPONENTS].sort()).toEqual(
		[...tedixCatalog.componentNames].sort(),
	);
	expect([...GENERATED_REPLY_ACTIONS].sort()).toEqual(
		[
			...tedixCatalog.actionNames,
			...(tedixCatalog.schema.builtInActions ?? []).map(({ name }) => name),
		].sort(),
	);
});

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
