import { expect, it } from "vite-plus/test";
import { buildToolDeclaration } from "./compact-types";

it("documents input constraints alongside types, descriptions and defaults", () => {
	const declaration = buildToolDeclaration({
		namespace: "work",
		tool: "list_work_interaction_cli_rows",
		inputSchema: {
			type: "object",
			properties: {
				limit: { type: "integer", minimum: 1, maximum: 5, default: 5 },
				offset: { type: "integer", minimum: 0 },
				priority: { type: "number", maximum: 10 },
				states: { type: "array", items: { type: "string" }, maxItems: 1 },
				since: {
					type: "string",
					format: "date-time",
					description: "Start of the activity window.",
				},
			},
			required: ["since"],
		},
	});

	expect(declaration).toMatch(/\b1-5\b.*default: 5\b.*\s+limit\?: number/i);
	expect(declaration).toMatch(/min: 0\b.*\s+offset\?: number/i);
	expect(declaration).toMatch(/max: 10\b.*\s+priority\?: number/i);
	expect(declaration).toMatch(/max items: 1\b.*\s+states\?: Array<string>/i);
	expect(declaration).toMatch(
		/date-time.*Start of the activity window.*\s+since: string/,
	);
});

it("keeps constraints visible when field notes and the input declaration are clipped", () => {
	const properties = Object.fromEntries(
		Array.from({ length: 30 }, (_, index) => [
			`field${index}`,
			{ type: "string", format: "date-time", description: "x".repeat(1_000) },
		]),
	);
	const declaration = buildToolDeclaration({
		namespace: "example",
		tool: "list_events",
		inputSchema: { properties, required: ["field29"] },
	});

	expect(declaration).toMatch(/\/\*\* .*date-time.*x+… \*\/\s+field29: string/);
	expect(declaration).toMatch(/omitted/i);
	for (const [, note] of declaration.matchAll(/\/\*\* (.*?) \*\//g)) {
		expect(note?.length).toBeLessThanOrEqual(400);
	}
	const fieldRows = declaration.match(/^.*(?:\/\*\*|field\d+).*\n/gm);
	expect(fieldRows?.join("").length).toBeLessThanOrEqual(8_000);
});
