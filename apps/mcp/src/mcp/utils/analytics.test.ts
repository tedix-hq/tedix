import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const createEvent = vi.fn();
const createTelemetryBatch = vi.fn();
const recordVerifiedMcpExecution = vi.fn();

vi.mock("../../lib/api-client", () => ({
	getApiClient: vi.fn(() => ({
		audit: { createEvent, createTelemetryBatch },
		externalAgentIdentity: { recordVerifiedMcpExecution },
	})),
}));

import { getApiClient } from "../../lib/api-client";

import { truncateErrorMessage } from "./analytics";

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
	await vi.runAllTimersAsync();
	vi.useRealTimers();
});

describe("MCP caller telemetry helpers", () => {
	it("redacts credentials embedded in ordinary error strings before telemetry", () => {
		const bearer = [
			`eyJ${"a".repeat(12)}`,
			"b".repeat(12),
			"c".repeat(12),
		].join(".");
		const github = `ghp_${"1".repeat(20)}`;
		const message = truncateErrorMessage(
			`upstream rejected Authorization: Bearer ${bearer} and key ${github}`,
		);
		expect(message).not.toContain("eyJ");
		expect(message).not.toContain("ghp_");
		expect(message).toContain("[REDACTED]");
	});
});
