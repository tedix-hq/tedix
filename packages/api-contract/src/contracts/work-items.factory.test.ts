import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { CreateWorkItemInputSchema } from "../schemas/work-item-input";

describe("Work Item factory contract", () => {
	function inputSchema(name: "startAttempt" | "submitEvidence") {
		return workItemsContract[name]["~orpc"].inputSchemas[0]!;
	}

	it("rejects lifecycle state on create", () => {
		for (const state of [
			{ status: "in_progress" },
			{ disposition: "completed" },
		]) {
			expect(
				CreateWorkItemInputSchema.safeParse({ title: "Fix x", ...state })
					.success,
			).toBe(false);
		}
	});

	it("rejects a blank title and trims surrounding spaces", () => {
		expect(CreateWorkItemInputSchema.safeParse({ title: "   " }).success).toBe(
			false,
		);
		expect(CreateWorkItemInputSchema.parse({ title: "  Fix x  " }).title).toBe(
			"Fix x",
		);
	});

	it("strips caller-supplied executor identity and attempt expiry", () => {
		const start = inputSchema("startAttempt").parse({
			id: "11111111-1111-4111-8111-111111111111",
			tediId: "22222222-2222-4222-8222-222222222222",
			expiresAt: "2099-01-01T00:00:00Z",
		});
		expect(start).not.toHaveProperty("tediId");
		expect(start).not.toHaveProperty("expiresAt");
	});

	it("accepts system evidence without assigning an attempt", () => {
		const systemEvidence = inputSchema("submitEvidence").parse({
			id: "11111111-1111-4111-8111-111111111111",
			claimKey: "delivery_receipt",
			kind: "email_receipt",
			uri: "artifact://receipt/1",
		});
		expect(systemEvidence.attemptId).toBeUndefined();
	});

	it("describes every submit_work_evidence input field for tool callers", () => {
		const properties = z.toJSONSchema(
			inputSchema("submitEvidence"),
		).properties!;
		expect(properties).toHaveProperty("attemptId");
		for (const [name, property] of Object.entries(properties))
			expect(
				(property as { description?: string }).description,
				name,
			).toBeTruthy();
	});
});
