import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { procedureOutputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { z } from "zod";
import { expect, it } from "vite-plus/test";
import { WORK_ITEM_TOOLS } from "./aggregate-tedis-work-items";

it.each([
	"attach_work_item_source",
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

it("offers every contract relation kind on link_work_items", () => {
	const link = WORK_ITEM_TOOLS.find(({ name }) => name === "link_work_items");
	const properties = link?.inputSchema.properties as
		| Record<string, { enum?: string[]; description?: string }>
		| undefined;

	expect(properties?.relationType?.enum).toEqual([
		"blocks",
		"supersedes",
		"duplicates",
		"references",
	]);
	expect(properties?.metadata?.description).toContain("requiresVerification");
});

it("names the cursor input of list_work_item_comments", () => {
	const tool = WORK_ITEM_TOOLS.find(
		({ name }) => name === "list_work_item_comments",
	);

	expect(tool?.description).toContain("commentsNextCursor");
	expect(tool?.description).toContain("as cursor");
});

it("describes the paging fields of list_work_item_events", () => {
	const tool = WORK_ITEM_TOOLS.find(
		({ name }) => name === "list_work_item_events",
	);
	const properties = tool?.inputSchema.properties as
		| Record<string, { description?: string }>
		| undefined;
	const output = z.toJSONSchema(
		procedureOutputSchema(workItemsContract.listEvents) as z.ZodType,
	) as { properties: Record<string, { description?: string }> };

	expect(properties?.afterSequence?.description).toContain("nextSequence");
	expect(properties?.limit?.description).toContain("Maximum");
	expect(output.properties.nextSequence?.description).toContain(
		"afterSequence",
	);
	expect(output.properties.nextSequence?.description).toContain("Null");
});

it("tells MCP callers to stop after a stale Attempt heartbeat conflict", () => {
	const heartbeat = WORK_ITEM_TOOLS.find(
		({ name }) => name === "heartbeat_work_attempt",
	);

	expect(heartbeat?.description).toContain("lease");
	expect(heartbeat?.description).toContain("CONFLICT (STALE_ATTEMPT)");
	expect(heartbeat?.description).toContain("stop this run immediately");
	expect(heartbeat?.description).toContain("never call this heartbeat again");
	expect(heartbeat?.description).toContain(
		"Read the Work Item before requesting a new Attempt",
	);
});
