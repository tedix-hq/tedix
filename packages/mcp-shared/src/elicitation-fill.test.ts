import { describe, expect, it } from "vite-plus/test";
import { resolveInputRequestsDeterministic } from "./elicitation-fill";

describe("resolveInputRequestsDeterministic", () => {
	it.each([
		["URL mode", { method: "elicitation/create", params: { mode: "url" } }],
		[
			"unknown mode",
			{ method: "elicitation/create", params: { mode: "other" } },
		],
		["missing method", { params: { mode: "form" } }],
	])("declines the request batch for %s", (_label, unsupported) => {
		expect(
			resolveInputRequestsDeterministic({
				form: { method: "elicitation/create", params: { mode: "form" } },
				unsupported,
			}),
		).toBeNull();
	});

	it("fills explicit and implicit forms without granting confirmation", () => {
		expect(
			resolveInputRequestsDeterministic({
				profile: {
					method: "elicitation/create",
					params: {
						mode: "form",
						requestedSchema: {
							properties: { name: { type: "string", default: "Tedix" } },
						},
					},
				},
				deletion: {
					method: "elicitation/create",
					params: {
						requestedSchema: {
							type: "object",
							properties: { confirm: { type: "boolean" } },
							required: ["confirm"],
						},
					},
				},
			}),
		).toEqual({
			profile: { action: "accept", content: { name: "Tedix" } },
			deletion: { action: "accept", content: { confirm: false } },
		});
	});
});
