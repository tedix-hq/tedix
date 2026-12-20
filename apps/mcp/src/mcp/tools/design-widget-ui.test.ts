import { buildEditUserPrompt } from "@json-render/core";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import {
	buildDesignPrompt,
	createDesignWidgetUiInputSchema,
} from "./design-widget-ui-prompt";

describe("design_widget_ui", () => {
	it("bounds both JSON sections in a new design prompt", () => {
		const outputSchema = { description: "s".repeat(2200) };
		const sampleData = { text: "d".repeat(4200) };
		const prompt = buildDesignPrompt({
			tool: {
				toolId: "list_notes",
				title: "List notes",
				description: null,
				outputSchema,
			},
			sampleData,
			designGoal: "Show the latest notes",
		});

		expect(prompt).toContain(
			`Output Schema:\n\`\`\`json\n${JSON.stringify(outputSchema, null, 2).slice(0, 2000)}... [truncated]\n\`\`\``,
		);
		expect(prompt).toContain(
			`Sample Data:\n\`\`\`json\n${JSON.stringify(sampleData, null, 2).slice(0, 4000)}... [truncated]\n\`\`\``,
		);
		expect(prompt).toContain("Design Goal: Show the latest notes");
	});

	it("uses a YAML merge prompt when refining an existing spec by default", () => {
		const currentSpec = {
			root: "root",
			elements: { root: { type: "Text", props: { text: "Notes" } } },
		};
		const prompt = buildDesignPrompt({
			tool: {
				toolId: "list_notes",
				title: "List notes",
				description: null,
				outputSchema: null,
			},
			currentSpec,
		});

		expect(prompt).toBe(
			buildEditUserPrompt({
				prompt: "Refine this widget UI.",
				currentSpec,
				config: { modes: ["merge"] },
				format: "yaml",
			}),
		);
	});

	it("accepts generation without edit fields and rejects invalid IDs and edit modes", () => {
		const schema = z.object(createDesignWidgetUiInputSchema());
		const input = {
			toolId: "list_notes",
			appId: "c4e99773-f3d4-469b-a318-56db97cbff3e",
		};

		expect(schema.safeParse(input).success).toBe(true);
		expect(schema.safeParse({ ...input, appId: "invalid" }).success).toBe(
			false,
		);
		expect(schema.safeParse({ ...input, editMode: "replace" }).success).toBe(
			false,
		);
	});
});
