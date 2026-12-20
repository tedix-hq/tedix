import { expect, it } from "vite-plus/test";
import {
	gradeKernelRoute,
	parseEvalMetadata,
	recoverContractSuccessCriteria,
} from "./kernel-route-grade";

it("accepts JSON object metadata and rejects arrays and non-JSON values", () => {
	const metadata = { kernelRoute: { routeKind: "delegate_tedi" } };
	expect(parseEvalMetadata(metadata, "Eval metadata")).toEqual(metadata);
	expect(() => parseEvalMetadata([], "Eval metadata")).toThrow(
		"Eval metadata must be a JSON object",
	);
	expect(() => parseEvalMetadata({ value: 1n }, "Eval metadata")).toThrow(
		"Eval metadata must be a JSON object",
	);
});

it("recovers valid contract criteria without changing the delegation grade", () => {
	const run = {
		runId: "run-1",
		status: "completed",
		events: [{ kind: "subagent.completed", payload: null, runId: "run-1" }],
	};
	const metadata = { kernelRoute: { routeKind: "delegate_tedi" } };
	const withContract = {
		...metadata,
		homeDelegation: {
			workOrder: {
				contract: { successCriteria: [" Cite the source. ", "", " ", 42] },
			},
		},
	};
	const grade = gradeKernelRoute({ ...run, metadata });
	expect(grade.passed).toBe(true);
	expect(recoverContractSuccessCriteria(withContract)).toEqual([
		" Cite the source. ",
	]);
	expect(gradeKernelRoute({ ...run, metadata: withContract })).toEqual({
		...grade,
		contract: { criteriaMet: null },
	});

	const malformed = {
		...metadata,
		homeDelegation: { workOrder: { contract: { successCriteria: "invalid" } } },
	};
	expect(gradeKernelRoute({ ...run, metadata: malformed })).toEqual(grade);
});
