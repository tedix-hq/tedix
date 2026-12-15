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

	expect(declaration).toContain("/** 1-5. Default: 5 */\n  limit?: number;");
	expect(declaration).toContain("/** Min: 0. */\n  offset?: number;");
	expect(declaration).toContain("/** Max: 10. */\n  priority?: number;");
	expect(declaration).toContain(
		"/** Max items: 1. */\n  states?: Array<string>;",
	);
	expect(declaration).toContain(
		"/** Format: date-time. Start of the activity window. */\n  since: string;",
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
	const fieldNotes = Array.from(declaration.matchAll(/\/\*\* (.*?) \*\//g));

	expect(fieldNotes[0]?.[1]).toMatch(/^Format: date-time\. x+…$/);
	expect(fieldNotes.every(([, note]) => note?.length === 400)).toBe(true);
	expect(declaration).toContain("field29: string;");
	expect(declaration).not.toContain("field28?: string;");
	expect(declaration).toContain("more fields omitted");
	const fieldRows = declaration
		.split("\n")
		.filter((line) => /^  (\/\*\*|field)/.test(line));
	expect(fieldRows.join("\n").length + 1).toBeLessThanOrEqual(8_000);
});
