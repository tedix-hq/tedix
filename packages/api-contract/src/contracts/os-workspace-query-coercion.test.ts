import { expect, it } from "vite-plus/test";
import { osWorkspacesContract } from "./os-workspaces";

const id = "00000000-0000-4000-8000-000000000001";
const { workspaces, gadgets, outputs, resources } = osWorkspacesContract;

it.each([
	{ name: "workspaces.list", procedure: workspaces.list, input: {} },
	{
		name: "gadgets.list",
		procedure: gadgets.list,
		input: { workspaceId: id },
	},
])("$name accepts integer pagination query strings", ({ procedure, input }) => {
	const schema = procedure["~orpc"].inputSchemas[0]!;

	expect(schema.parse({ ...input, limit: "20", offset: "40" })).toMatchObject({
		limit: 20,
		offset: 40,
	});
	expect(schema.safeParse({ ...input, offset: "1.5" }).success).toBe(false);
	expect(schema.safeParse({ ...input, offset: "-1" }).success).toBe(false);
});

it("workspaces.list rejects fractional and oversized limits", () => {
	const schema = workspaces.list["~orpc"].inputSchemas[0]!;
	expect(schema.safeParse({ limit: "1.5" }).success).toBe(false);
	expect(schema.safeParse({ limit: "201" }).success).toBe(false);
});

it("outputs.history accepts integer revision query strings", () => {
	const schema = outputs.history["~orpc"].inputSchemas[0]!;
	const input = { outputId: id };

	expect(schema.parse({ ...input, beforeRevision: "3" })).toMatchObject({
		beforeRevision: 3,
	});
	expect(schema.parse({ ...input, revision: "3" })).toMatchObject({
		revision: 3,
	});
	expect(schema.safeParse({ ...input, beforeRevision: "1.5" }).success).toBe(
		false,
	);
	expect(schema.safeParse({ ...input, revision: "0" }).success).toBe(false);
});

it("resources.readPdf accepts integer page and character query strings", () => {
	const schema = resources.readPdf["~orpc"].inputSchemas[0]!;
	const input = { workspaceId: id, resourceId: id };

	expect(
		schema.parse({
			...input,
			pageStart: "3",
			pageLimit: "2",
			charOffset: "40",
		}),
	).toMatchObject({ pageStart: 3, pageLimit: 2, charOffset: 40 });
	expect(schema.safeParse({ ...input, pageStart: "1.5" }).success).toBe(false);
	expect(schema.safeParse({ ...input, pageLimit: "3" }).success).toBe(false);
});
