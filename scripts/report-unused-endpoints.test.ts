import { expect, test } from "bun:test";
import { findUncalled } from "./report-unused-endpoints";

test("treats contract segments literally while recognizing supported caller syntax", () => {
	const source = [
		"orpc.billing\n ?. $quote+()",
		'"workspace/read"',
		'"workItems.list"',
		"orpc.billing.$summary()",
	].join("\n");
	expect(
		findUncalled(
			[
				"billing.$quote+",
				"workspace.read",
				"workItems.list",
				"billing.$summary+",
			],
			source,
		),
	).toEqual(["billing.$summary+"]);
});
