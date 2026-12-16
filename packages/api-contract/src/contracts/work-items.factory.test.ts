import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { workItemAttemptsProcedures } from "@tedix/api-contract/contracts/work-items-attempts";
import { CreateWorkItemInputSchema } from "../schemas/work-items";

describe("Work Item factory contract", () => {
	function inputSchema(name: keyof typeof workItemAttemptsProcedures) {
		return workItemAttemptsProcedures[name]["~orpc"].inputSchemas[0]!;
	}

	it("rejects lifecycle state on create", () => {
		expect(
			CreateWorkItemInputSchema.safeParse({
				title: "Implement artifact-neutral evidence",
				status: "in_progress",
			}),
		).toMatchObject({ success: false });
		expect(
			CreateWorkItemInputSchema.safeParse({
				title: "Implement artifact-neutral evidence",
				disposition: "completed",
			}),
		).toMatchObject({ success: false });
	});

	it("rejects a blank title and trims surrounding spaces", () => {
		expect(CreateWorkItemInputSchema.safeParse({ title: "   " }).success).toBe(
			false,
		);
		expect(CreateWorkItemInputSchema.parse({ title: "  Fix x  " }).title).toBe(
			"Fix x",
		);
	});

	it("derives executor identity and keeps the attempt fence server-authoritative", () => {
		const start = inputSchema("startAttempt").parse({
			id: "11111111-1111-4111-8111-111111111111",
			tediId: "22222222-2222-4222-8222-222222222222",
		});
		expect(start).not.toHaveProperty("tediId");
		expect(start).not.toHaveProperty("expiresAt");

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
		expect(Object.keys(properties).sort()).toEqual(
			[
				"attemptId",
				"claimKey",
				"digest",
				"id",
				"kind",
				"label",
				"mediaType",
				"metadata",
				"uri",
			].sort(),
		);
		for (const [name, property] of Object.entries(properties))
			expect(
				(property as { description?: string }).description,
				name,
			).toBeTruthy();
	});

	it("rejects attempt and evidence metadata over 2,048 nodes", () => {
		const id = "11111111-1111-4111-8111-111111111111";
		const metadata = {
			items: Array.from({ length: 2_049 }, (_, index) => index),
		};
		const inputs = {
			startAttempt: { id, metadata },
			settleAttempt: {
				id,
				attemptId: "22222222-2222-4222-8222-222222222222",
				outcome: "succeeded",
				metadata,
			},
			submitEvidence: {
				id,
				claimKey: "delivery_receipt",
				kind: "email_receipt",
				uri: "artifact://receipt/1",
				metadata,
			},
		} as const;
		for (const [name, input] of Object.entries(inputs)) {
			const procedure = name as keyof typeof inputs;
			expect(inputSchema(procedure).safeParse(input).success, name).toBe(false);
			expect(
				inputSchema(procedure).safeParse({
					...input,
					metadata: { items: [1, 2, 3] },
				}).success,
				name,
			).toBe(true);
		}
	});
});
