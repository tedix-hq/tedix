import { describe, expect, it } from "vite-plus/test";
import {
	ownerToolExecutionNextStep,
	parseOwnerToolExecution,
} from "./owner-tool-execution";

describe("ownerToolExecutionNextStep", () => {
	const consumedAt = "2026-11-05T11:43:44.838Z";

	it("offers a retry for a cut-off run only if the gateway never consumed it", () => {
		const now = Date.parse("2026-11-06T09:30:00.000Z");
		const cutOff = parseOwnerToolExecution({
			status: "running",
			startedAt: "2026-11-05T11:43:38.705Z",
		});
		expect(ownerToolExecutionNextStep(cutOff, { now })).toBe("retry");
		expect(ownerToolExecutionNextStep(cutOff, { now, consumedAt })).toBe(
			"outcome_unknown",
		);
	});

	it("returns an old session-bound refusal to the requesting agent", () => {
		const failure = parseOwnerToolExecution({
			status: "failed",
			retryable: false,
			error:
				"FORBIDDEN: External-agent lifecycle call must match the gateway-verified principal, session, and client",
		});
		expect(ownerToolExecutionNextStep(failure, { consumedAt })).toBe(
			"requester",
		);
	});
});
