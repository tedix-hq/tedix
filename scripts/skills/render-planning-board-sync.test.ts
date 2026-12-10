import { expect, it } from "bun:test";
import { PlanningSyncConfigSchema } from "./render-planning-board-sync";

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
