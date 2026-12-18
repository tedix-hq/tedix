/**
 * Deterministic MRTR input-request resolver — pure-function unit tests.
 * Used by the apps/mcp upstream proxy to answer an upstream's input_required.
 */
import { describe, expect, it } from "vite-plus/test";
import {
	deterministicElicitationContent,
	resolveInputRequestsDeterministic,
} from "./elicitation-fill";

describe("deterministicElicitationContent", () => {
	it("fails closed: a required boolean confirm with no default → false", () => {
		expect(
			deterministicElicitationContent({
				type: "object",
				properties: { confirm: { type: "boolean" } },
				required: ["confirm"],
			}),
		).toEqual({ confirm: false });
	});
});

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

	it.each([{ mode: "form" }, {}])(
		"fills form input with params %j",
		(params) => {
			expect(
				resolveInputRequestsDeterministic({
					form: {
						method: "elicitation/create",
						params: {
							...params,
							requestedSchema: {
								properties: { name: { type: "string", default: "Tedix" } },
							},
						},
					},
				}),
			).toEqual({ form: { action: "accept", content: { name: "Tedix" } } });
		},
	);
});
