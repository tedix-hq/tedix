import { describe, expect, it } from "vite-plus/test";
import { effectivePersonalResourceBinding } from "./personal-resource-tool-binding";

describe("tenant bindings stay within the reviewed profile", () => {
	const account = {
		operation: "read",
		resourceType: "mailbox",
		target: "account",
	};
	it("refuses an installed binding that relabels an organise tool as read", () => {
		expect(
			effectivePersonalResourceBinding("google-gmail", "create_draft", account),
		).toBeUndefined();
		expect(
			effectivePersonalResourceBinding("google-gmail", "get_thread", {
				...account,
				resourceType: "calendar_account",
			}),
		).toBeUndefined();
	});
});
