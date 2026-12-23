import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { createDesignWidgetUiInputSchema } from "./design-widget-ui-prompt";

describe("design_widget_ui", () => {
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
