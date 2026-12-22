import * as z from "zod";
import { expect, it } from "vite-plus/test";
import {
	ListWorkCliProjectionInputSchema,
	WorkAttemptCliProjectionInputSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import {
	zodToStructuredOutputJsonSchema,
	zodToToolInputJsonSchema,
} from "./tool-json-schema";

it("publishes the distinct limits for single and batched Attempt reads", () => {
	const input = z.fromJSONSchema(
		zodToToolInputJsonSchema(WorkAttemptCliProjectionInputSchema),
	);
	const id = "00000000-0000-4000-8000-000000000022";
	expect(input.safeParse({ id, limit: 3 }).success).toBe(true);
	expect(input.safeParse({ workItemIds: [id] }).success).toBe(true);
	expect(input.safeParse({ workItemIds: [id], limit: 3 }).success).toBe(false);
	expect(input.safeParse({ id, workItemIds: [id] }).success).toBe(false);
});

it("serves a Work list page of 50 when a caller asks for more", () => {
	const published = z.fromJSONSchema(
		zodToToolInputJsonSchema(ListWorkCliProjectionInputSchema),
	);
	expect(published.safeParse({ limit: 200 }).success).toBe(true);
	expect(ListWorkCliProjectionInputSchema.parse({ limit: 200 }).limit).toBe(50);
	expect(ListWorkCliProjectionInputSchema.safeParse({ limit: 0 }).success).toBe(
		false,
	);
});

it("validates array results inside the ToolHandler structuredContent envelope", () => {
	const schema = zodToStructuredOutputJsonSchema(
		z.array(z.object({ id: z.string() })),
	);
	expect.assert(schema);
	const output = z.fromJSONSchema(schema);
	const data = [{ id: "a" }];
	expect(output.safeParse({ data }).success).toBe(true);
	expect(output.safeParse(data).success).toBe(false);
	expect(output.safeParse({}).success).toBe(false);
	expect(output.safeParse({ data, extra: true }).success).toBe(false);
	expect(output.safeParse({ data: [{}] }).success).toBe(false);
});
