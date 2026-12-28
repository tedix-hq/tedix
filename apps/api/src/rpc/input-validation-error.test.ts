import { ORPCError, ValidationError } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { z } from "zod";
import { GetWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-detail";
import {
	describeValidationIssues,
	enrichInputValidationError,
} from "./input-validation-error";

/**
 * Reproduce the shape oRPC throws when input-schema validation fails (see
 * @orpc/server validateInput): BAD_REQUEST + "Input validation failed" with the
 * standard-schema issues on both `cause` (ValidationError) and `data.issues`.
 */
function inputValidationError(
	issues: Array<{ message: string; path?: Array<PropertyKey> }>,
): ORPCError<"BAD_REQUEST", { issues: unknown }> {
	return new ORPCError("BAD_REQUEST", {
		message: "Input validation failed",
		data: { issues },
		cause: new ValidationError({ message: "Input validation failed", issues }),
	});
}

/**
 * Issue shapes below mirror zod 4's standard-schema output: oRPC forwards the
 * validator's raw issues, so `code`, `keys` and `maximum` are available to
 * turn "what is wrong" into "what to send instead".
 */
describe("describeValidationIssues hints", () => {
	it("only suggests paging fields declared with the limit", () => {
		const issue = {
			code: "too_big",
			maximum: 20,
			path: ["limit"],
			message: "Too big",
		};
		const hint = (schema?: unknown) =>
			(
				enrichInputValidationError(
					inputValidationError([issue]),
					schema,
				) as Error
			).message;
		const comments = hint(procedureInputSchema(workItemsContract.listComments));
		expect(comments).toContain("cursor");
		expect(comments).not.toContain("offset");
		const events = hint(procedureInputSchema(workItemsContract.listEvents));
		expect(events).toContain("afterSequence");
		expect(events).toContain("beforeSequence");
		expect(events).not.toContain("offset");
		const offset = z.object({ limit: z.number().max(20), offset: z.number() });
		expect(hint(offset)).toContain("offset");
		expect(hint()).toMatch(/limit ≤ 20$/);
		expect(
			describeValidationIssues(
				[{ ...issue, path: ["child", "limit"] }],
				offset,
			),
		).not.toContain("offset");
	});

	it("never echoes a submitted value, only key names", () => {
		const secret = "submitted-value-must-not-appear";
		const described = describeValidationIssues([
			{
				code: "invalid_format",
				format: "uuid",
				input: secret,
				path: ["id"],
				message: "Invalid UUID",
			},
			{
				code: "unrecognized_keys",
				keys: ["token"],
				input: { token: secret },
				path: [],
				message: 'Unrecognized key: "token"',
			},
			{
				code: "too_big",
				maximum: 100,
				input: 9999,
				path: ["limit"],
				message: "Too big: expected number to be <=100",
			},
		]);
		expect(described).not.toContain(secret);
		expect(described).not.toContain("9999");
		expect(described).toContain("received keys: [token]");
	});

	it("points a missing or malformed appId at list_apps, not the Work board", () => {
		const described = describeValidationIssues([
			{
				code: "invalid_type",
				expected: "string",
				path: ["appId"],
				message: "App ID must be a valid UUID",
			},
		]);
		expect(described).toContain("list_apps");
		expect(described).toContain("get_app_by_slug");
		expect(described).not.toContain("list_work_item_cli_rows");
	});

	it("only points Work Item UUIDs at the Work board", () => {
		const issue = { code: "invalid_format", message: "Invalid UUID" };
		expect(describeValidationIssues([{ ...issue, path: ["attemptId"] }])).toBe(
			"attemptId: Invalid UUID",
		);
		expect(describeValidationIssues([{ ...issue, path: ["id"] }])).toContain(
			"list_work_item_cli_rows",
		);
		expect(
			describeValidationIssues([{ ...issue, path: ["workItemIds", 0] }]),
		).toContain("list_work_item_cli_rows");
	});

	it("caps the description at 300 characters and clips long key names", () => {
		const described = describeValidationIssues([
			{
				code: "unrecognized_keys",
				keys: Array.from({ length: 20 }, (_, i) => `k${i}-${"x".repeat(60)}`),
				path: [],
				message: "Unrecognized keys",
			},
			...Array.from({ length: 5 }, (_, i) => ({
				code: "invalid_format",
				path: [`ref${i}`],
				message: "Invalid UUID",
			})),
		]);
		expect(described).not.toBeNull();
		expect(described?.length).toBeLessThanOrEqual(300);
		expect(described?.endsWith("…")).toBe(true);
	});
});

describe("describeValidationIssues for getById", () => {
	it("names the id rule for a malformed id instead of (root): Invalid input", () => {
		const result = GetWorkItemInputSchema.safeParse({ id: "5dc5157" });
		expect(result.success).toBe(false);
		const described = describeValidationIssues(result.error?.issues);
		expect(described).toMatch(/^id: /);
		expect(described).toContain("full UUID");
		expect(described).not.toContain("(root)");
		expect(described).not.toContain("Invalid input");
	});
});

describe("enrichInputValidationError", () => {
	it("preserves the structured issues payload on data", () => {
		const original = inputValidationError([
			{ message: "Required", path: ["content"] },
		]);
		const enriched = enrichInputValidationError(original) as ORPCError<
			string,
			{ issues: unknown }
		>;
		expect(enriched).not.toBe(original);
		expect(enriched.data).toEqual(original.data);
	});

	it("falls back to data.issues when cause is not a ValidationError", () => {
		const error = new ORPCError("BAD_REQUEST", {
			message: "Input validation failed",
			data: { issues: [{ message: "Required", path: ["content"] }] },
		});
		const enriched = enrichInputValidationError(error) as ORPCError<
			string,
			unknown
		>;
		expect(enriched.message).toBe("Input validation failed: content: Required");
	});
});
