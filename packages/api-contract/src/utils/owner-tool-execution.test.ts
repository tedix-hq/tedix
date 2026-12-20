import { describe, expect, it } from "vite-plus/test";
import {
	ownerToolExecutionNextStep,
	parseOwnerToolExecution,
} from "./owner-tool-execution";

describe("ownerToolExecutionNextStep", () => {
	const now = Date.parse("2026-11-06T09:30:00.000Z");
	const cutOff = parseOwnerToolExecution({
		status: "running",
		startedAt: "2026-11-05T11:43:38.705Z",
	});
	it("never offers a retry for a cut-off run the gateway consumed", () => {
		expect(
			ownerToolExecutionNextStep(cutOff, {
				consumedAt: "2026-11-05T11:43:44.838Z",
				now,
			}),
		).toBe("outcome_unknown");
		expect(ownerToolExecutionNextStep(cutOff, { now })).toBe("retry");
	});
	it("returns an old session-bound refusal to the requesting agent", () => {
		const failure = parseOwnerToolExecution({
			status: "failed",
			retryable: false,
			error:
				"FORBIDDEN: External-agent lifecycle call must match the gateway-verified principal, session, and client",
		});
		expect(
			ownerToolExecutionNextStep(failure, {
				now,
				consumedAt: "2026-11-05T11:43:44.838Z",
			}),
		).toBe("requester");
	});
});
