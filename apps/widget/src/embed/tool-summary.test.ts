import { expect, it } from "vite-plus/test";
import { activityRowText } from "./tool-summary";

type ActivityRowInput = Parameters<typeof activityRowText>[0][number];

const copy = {
	checked: () => "Checked Acme",
	checking: () => "Checking Acme…",
	failed: () => "Acme could not be reached",
	results: (count: number) => `${count} results`,
	times: (count: number) => `${count}×`,
};

it("never shows a visitor the callable, its arguments or a raw result payload", () => {
	const activity = {
		id: "a",
		status: "completed",
		startedAt: 1000,
		finishedAt: 1200,
		result: { note: "RAW-RESULT-PAYLOAD" },
		toolName: "shop.secret_callable",
		args: { token: "RAW-ARGUMENT" },
	} as ActivityRowInput;
	for (const status of ["running", "completed", "error"] as const) {
		const { text } = activityRowText([{ ...activity, status }], copy);
		expect(text).not.toMatch(/secret_callable|RAW-ARGUMENT|RAW-RESULT-PAYLOAD/);
	}
});
