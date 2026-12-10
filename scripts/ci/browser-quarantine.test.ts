import { expect, test } from "bun:test";
import { validateQuarantine } from "./browser-quarantine.mjs";
import never from "./never-quarantine.json";

const entry = {
	testId: "apps/os/browser-tests/example.spec.ts::phone light",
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
test("security, auth, billing, migration and mixed critical suites can never be quarantined", () => {
	for (const name of [
		"security",
		"oauth",
		"billing",
		"migration",
		"permissions",
		"tenant",
		"credentials",
		"payment",
		"shell",
		"topbar",
	])
		expect(() =>
			validateQuarantine(
				[
					{
						...entry,
						testId: `apps/os/browser-tests/${name}.spec.ts::phone light`,
					},
				],
				never,
				now,
			),
		).toThrow("Never quarantine");
});
