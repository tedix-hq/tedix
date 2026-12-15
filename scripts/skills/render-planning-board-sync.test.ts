import { expect, it } from "bun:test";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { validateWorkflowSource } from "@tedix/db/queries/cognitive/workflow-source-validation";
import {
	PlanningSyncConfigSchema,
	renderPlanningSync,
} from "./render-planning-board-sync";

const id = "11111111-1111-4111-8111-111111111111";
const config = {
	boardKey: "sample-planning",
	ownerTediId: id,
	objectiveId: id,
	decisionUserId: "sample-owner",
	stateOutputId: id,
	reportOutputId: "22222222-2222-4222-8222-222222222222",
	osBaseUrl: "https://example.test",
	projectsSource: `collection://${id}`,
	tasksSource: `collection://${id}`,
	meetingsSource: `collection://${id}`,
	projectFields: {
		name: "Name",
		status: "Status",
		due: "Due",
		start: "Start",
		type: "Type",
		next: "Next",
		tasks: "Tasks",
		meetings: "Meetings",
	},
	taskFields: {
		name: "Task",
		status: "Status",
		due: "Due",
		project: "Project",
	},
	meetingFields: { name: "Meeting", date: "Date", project: "Project" },
	projectStatuses: { Planning: "active" },
	activeStatuses: ["Planning"],
	exportProjectStatus: "Planning",
	exportTaskStatus: "Todo",
	exportSince: "2026-01-01T00:00:00.000Z",
	timeZone: "Europe/Berlin",
	workingDays: ["Mon"],
	workingHours: [9],
	nightlyHour: 3,
};
it("rejects arbitrary signal writers and embedded credentials", () => {
	expect(
		PlanningSyncConfigSchema.safeParse({
			...config,
			signalReaders: [{ namespace: "gmail", method: "send" }],
		}).success,
	).toBe(false);
	expect(
		PlanningSyncConfigSchema.safeParse({
			...config,
			osBaseUrl: "https://name:password@example.test",
		}).success,
	).toBe(false);
	expect(
		PlanningSyncConfigSchema.safeParse({ ...config, reportOutputId: id })
			.success,
	).toBe(false);
});

it("renders one self-contained native workflow with the board config pinned", async () => {
	const draft = await renderPlanningSync(config);
	const path = "scripts/workflow.ts";
	expect(Object.keys(draft.files)).toEqual([path]);
	const source = draft.files[path];
	expect(
		validateWorkflowSource(
			source,
			path,
			parseCapabilityManifest(draft.content),
		),
	).toEqual([]);
	const { default: workflow } = await import(
		`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
	);
	await expect(workflow.run({}, {}, {})).rejects.toThrow(
		"Native workflow run identity is required",
	);
});
