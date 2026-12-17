import type { DbClient } from "@tedix/db/client";
import { expect, it, vi } from "vite-plus/test";
import { executeJevJudgment } from "./jev-judgment";
import { requestFilingFitModel } from "./request-filing-fit";

vi.mock("./jev-judgment", () => ({ executeJevJudgment: vi.fn() }));

it("rejects 300 work item IDs before executing judgment", async () => {
	const chooseProject = requestFilingFitModel(
		{} as DbClient,
		{} as CloudflareEnv,
		"org-example",
	);

	await expect(
		chooseProject({
			context: "File this request",
			projectIds: ["project-example"],
			workItemIds: Array.from({ length: 300 }, (_, index) => `work-${index}`),
		}),
	).rejects.toThrow("Request filing work items exceed choice options");
	expect(executeJevJudgment).not.toHaveBeenCalled();
});
