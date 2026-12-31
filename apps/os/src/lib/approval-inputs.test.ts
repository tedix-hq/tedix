import { expect, it } from "vite-plus/test";
import { approvalInputs, approvalTarget } from "./approval-inputs";

it("shows a person everything a message would send and who gets it", () => {
	const body = "Price list. ".repeat(100).trim();
	const args = {
		body,
		messageId: "m-1",
		attachments: [{ filename: "prices.pdf", size: 12 }],
		bcc: "legal@example.com",
		to: ["a@example.com", "b@example.com"],
	};
	expect(approvalInputs(args)).toEqual({
		inputs: [
			{ key: "to", label: "To", value: "a@example.com, b@example.com" },
			{ key: "bcc", label: "Bcc", value: "legal@example.com" },
			{ key: "body", label: "Body", value: body },
			{ key: "attachments", label: "Attachments", value: "prices.pdf" },
		],
		omitted: true,
	});
	expect(approvalTarget(args)).toBe("to a@example.com and 1 more");
	// Neither a date nor a folder is somebody who receives something.
	expect(approvalTarget({ to: "2026-12-31", title: "Q4 report" })).toBe(
		"“Q4 report”",
	);
});
