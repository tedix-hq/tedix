import { expect, it } from "vite-plus/test";
import { AutomationEventSchema } from "@tedix/api-contract/schemas/automation-events";

it("does not let public automation producers choose a private ledger owner", () => {
	expect(
		AutomationEventSchema.safeParse({
			kind: "request_filing",
			organizationId: "00000000-0000-4000-8000-000000000001",
			userId: "user-ada",
			ownerSubject: "identity-ada",
		}).success,
	).toBe(false);
});
