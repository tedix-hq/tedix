import { describe, expect, it } from "vite-plus/test";
import { taskMatchFacts, taskStateLabel } from "./palette-task-dates";

const hit = {
	commentId: null,
	at: "2020-03-04T10:00:00.000Z",
	disposition: "accepted",
	completedAt: null,
	replacedBy: null,
};

describe("search match facts", () => {
	it("dates a comment and states whether its task is done", () => {
		expect(
			taskMatchFacts({
				...hit,
				commentId: "c1",
				disposition: "completed",
				completedAt: "2020-03-05T10:00:00.000Z",
			}),
		).toBe("Comment Mar 4, 2020 · Task done Mar 5, 2020");
	});

	it("says a task is open or cancelled, and names a replacement only when recorded", () => {
		expect(taskMatchFacts(hit)).toBe("Created Mar 4, 2020 · Open");
		expect(taskStateLabel({ ...hit, disposition: "cancelled" })).toBe(
			"Cancelled",
		);
		expect(
			taskMatchFacts({
				...hit,
				replacedBy: { title: "New quote", at: "2020-04-01T00:00:00.000Z" },
			}),
		).toBe("Created Mar 4, 2020 · Open · Replaced by “New quote” Apr 1, 2020");
	});
});
