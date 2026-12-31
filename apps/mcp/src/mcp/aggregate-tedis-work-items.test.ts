import { expect, it } from "vite-plus/test";
import { WORK_ITEM_TOOLS } from "./aggregate-tedis-work-items";

it.each([
	"attach_work_item_source",
	"remove_work_item_source",
	"list_work_item_sources",
	"reconcile_work_item_sources",
])("describes every input property of %s", (name) => {
	const tool = WORK_ITEM_TOOLS.find((tool) => tool.name === name);
	const properties = Object.entries(tool?.inputSchema.properties ?? {});
	expect(properties.length).toBeGreaterThan(0);
	for (const [field, schema] of properties) {
		expect(schema, field).toMatchObject({
			description: expect.stringMatching(/\S/),
		});
	}
});
