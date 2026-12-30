import { expect, it } from "vite-plus/test";
import { rememberWorkQueue, workQueueReturn } from "./work-queue-return";

it("returns to Done with its own label", () => {
	rememberWorkQueue({ tab: "done" });

	expect(workQueueReturn("planned")).toMatchObject({
		href: "/work?tab=done",
		label: "Done",
	});
});
