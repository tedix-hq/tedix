import { hasFactEvidence } from "@tedix/api-contract/utils/fact-evidence";
import { describe, expect, test } from "vite-plus/test";
import {
	feedbackSignalsFromEvidence,
	parseEvidencePayload,
} from "../../services/brain-feedback";
import { isIdempotentRationaleCompletion } from "./rationale-records-policy";

describe("rationale record memory feedback", () => {
	test("parses stringified evidence before deciding whether facts are present", () => {
		const evidence = JSON.stringify({
			provenance: {
				retrievedFacts: [{ factId: "fact-from-json", score: 0.9 }],
			},
		});

		expect(hasFactEvidence(evidence)).toBe(true);
		const payload = parseEvidencePayload(evidence);
		expect(feedbackSignalsFromEvidence(payload, "unverified")).toEqual([]);
		expect(feedbackSignalsFromEvidence(payload, "success")).toEqual([
			{ factIds: ["fact-from-json"], signal: "used" },
		]);
	});

	test("extracts historical facts arrays without treating metadata ids as facts", () => {
		expect(
			feedbackSignalsFromEvidence(
				{
					metadata: {
						id: "work-item-id",
						facts: [{ id: "fact-a" }, { factId: "fact-b" }],
					},
				},
				"success",
			),
		).toEqual([{ factIds: ["fact-a", "fact-b"], signal: "used" }]);
	});

	test("treats duplicate rationale completion with the same terminal status as idempotent", () => {
		expect(isIdempotentRationaleCompletion("success", "success")).toBe(true);
		expect(isIdempotentRationaleCompletion("failure", "failure")).toBe(true);
		expect(isIdempotentRationaleCompletion("partial", "partial")).toBe(true);
		expect(isIdempotentRationaleCompletion("pending", "success")).toBe(false);
		expect(isIdempotentRationaleCompletion("success", "failure")).toBe(false);
	});
});
