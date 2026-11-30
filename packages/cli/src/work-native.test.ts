import { describe, expect, it } from "bun:test";
import cliNativeEndpoints from "@tedix/api-contract/assets/cli-native-endpoints.v1.json";
import { WORK_NATIVE_ENDPOINTS } from "./work-native";
import {
	workWriteSchemas,
	workWriteLengthBug,
	boundedWorkWrite,
} from "./work-write";
import * as z from "zod";

describe("WORK_NATIVE_ENDPOINTS", () => {
	// The gateway marks a tool native-eligible only when the schema sync opts
	// its endpoint in. An endpoint missing from the reviewed asset reaches the
	// CLI as "native descriptor is denied, ineligible ...", as `work move` did.
	it("every native Work endpoint is opted in by the reviewed asset", () => {
		const reviewed = new Set(cliNativeEndpoints.nativeDirectEndpoints);
		const missing = Object.values(WORK_NATIVE_ENDPOINTS).filter(
			(endpoint) => !reviewed.has(endpoint),
		);
		expect(missing).toEqual([]);
		for (const endpoint of Object.values(WORK_NATIVE_ENDPOINTS))
			expect(() => workWriteSchemas(endpoint)).not.toThrow();
	});
});

it("classifies nested and thrown field length refusals as client bugs", () => {
	const issue = {
		code: "too_big",
		origin: "string",
		path: ["options", 0, "label"],
	};
	for (const value of [
		{ ok: false, error: JSON.stringify([issue]) },
		new Error(JSON.stringify([issue])),
		{ ok: false, error: `Input validation failed: ${JSON.stringify([issue])}` },
	]) {
		expect(workWriteLengthBug(value)).toMatchObject({
			code: "WORK_WRITE_CLIENT_BUG",
			field: "options.0.label",
		});
	}
	expect(
		workWriteLengthBug({ code: "FORBIDDEN", message: "Denied" }),
	).toBeUndefined();
});

it("uses a stricter live limit while retaining the whole original", async () => {
	const body = "x".repeat(20_000);
	const input = { id: "11111111-1111-4111-8111-111111111111", body };
	const live = z.object({ id: z.uuid(), body: z.string().max(200) });
	let saved: unknown;
	await boundedWorkWrite(
		"workItems/addComment",
		input,
		live,
		async (fields) => {
			saved = fields;
			return "evidence://original";
		},
	);
	expect(live.safeParse(input).success).toBe(true);
	expect(saved).toEqual({ body });
	expect(input.body).toContain("Full text: evidence://original");
});
