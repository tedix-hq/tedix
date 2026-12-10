import { expect, it } from "vite-plus/test";
import { shouldResumeOsBroker } from "@/shared/session-status";

it("resumes the broker only for an authenticated session without a broker error", () => {
	expect(shouldResumeOsBroker({ authenticated: false }, false)).toBe(false);
	expect(
		shouldResumeOsBroker({ authenticated: true, renewalRequired: true }, false),
	).toBe(true);
	expect(
		shouldResumeOsBroker({ authenticated: true, renewalRequired: true }, true),
	).toBe(false);
});
