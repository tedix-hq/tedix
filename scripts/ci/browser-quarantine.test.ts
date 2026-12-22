import { expect, test } from "bun:test";
import { validateQuarantine } from "./browser-quarantine.mjs";
import never from "./never-quarantine.json";

const entry = {
	testId: "apps/os/browser-tests/chat-topics.spec.ts::renames a topic",
	ownerWorkItem: "00000000-0000-4000-8000-000000000001",
	createdAt: "2026-10-22T12:00:00Z",
	expiresAt: "2026-10-29T00:00:00Z",
	failure: { name: "TimeoutError", message: "observed timeout" },
	evidence: {
		sha: "a".repeat(40),
		failedAt: "2026-10-22T10:00:00Z",
		passedAt: "2026-10-22T11:00:00Z",
		failedJob: "https://github.com/tedix-hq/tedix/actions/runs/1/job/2",
		passedJob: "https://github.com/tedix-hq/tedix/actions/runs/3/job/4",
	},
};
const now = Date.parse("2026-10-22T14:00:00Z");
test("valid flake evidence allows an ordinary case but cannot override protected suites", () => {
	expect(() => validateQuarantine([entry], never, now)).not.toThrow();

	for (const browserCase of [
		"workspace-permissions.spec.ts::denies access to a non-member",
		"billing.spec.ts::enforces the spend cap",
		"migration.spec.ts::preserves saved settings after upgrading",
		"shell-navigation.spec.ts::opens the workspace picker",
		"topbar.spec.ts::opens the account menu",
	]) {
		const testId = `apps/os/browser-tests/${browserCase}`;
		expect(() =>
			validateQuarantine([{ ...entry, testId }], never, now),
		).toThrow();
	}
});
