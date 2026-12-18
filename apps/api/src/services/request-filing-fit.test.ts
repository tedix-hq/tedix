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

it("scores the full menu with short keys and resolves them to resource IDs", async () => {
	const projects = Array.from({ length: 200 }, () => crypto.randomUUID());
	const work = crypto.randomUUID();
	vi.mocked(executeJevJudgment).mockResolvedValueOnce({
		model: "clef-flash",
		usage: { input_tokens: 80, output_tokens: 40 },
		answers: {
			project: {
				type: "choice",
				choice: "c200",
				probabilities: {
					...Object.fromEntries(
						projects.map((_, index) => [`c${index + 1}`, 0]),
					),
					c200: 0.9,
					NONE: 0.1,
					UNCLEAR: 0,
				},
				confidence: 0.9,
			},
			work: {
				type: "choice",
				choice: "c1",
				probabilities: { c1: 0.95, NONE: 0.05, UNCLEAR: 0 },
				confidence: 0.95,
			},
			actionable: { type: "noul", noul: 0.9 },
		},
	});
	const chooseProject = requestFilingFitModel(
		{} as DbClient,
		{} as CloudflareEnv,
		"org-example",
	);
	await expect(
		chooseProject({
			context: "File this request",
			projectIds: projects,
			workItemIds: [work],
		}),
	).resolves.toEqual({
		projectId: projects[199],
		workItemId: work,
		confidence: 0.9,
		actionable: true,
	});
	const questions = vi.mocked(executeJevJudgment).mock.lastCall?.[0].questions;
	expect(questions?.project).toMatchObject({
		criteria: {
			...Object.fromEntries(projects.map((id, index) => [`c${index + 1}`, id])),
			NONE: "NONE",
			UNCLEAR: "UNCLEAR",
		},
	});
});
