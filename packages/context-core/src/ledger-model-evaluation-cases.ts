import type { LedgerRowRef } from "./request-ledger";

export interface ScopeCase {
	id: string;
	rows: LedgerRowRef[];
	turn: string;
	activity: string;
	message: string;
	scopes: string;
	updates: Array<[string, string]>;
	lanes: Array<[string, boolean]>;
	mentions: string[];
}

export const scopeCases: ScopeCase[] = [
	{
		id: "scope-numeric-target-in-activity",
		rows: [
			{
				ref: "r1",
				kind: "request",
				status: "open",
				text: "Improve document lookup",
			},
		],
		message: "Also redesign the optional search icon.",
		scopes:
			"r1:\nReturn a document in under 5 seconds and an answer in under 3 seconds on 20 fixed requests.",
		turn: "Lookup implementation is finished. The measured acceptance target is still unmet.",
		activity:
			"Tests passed: 20 fixed requests. Document lookup p95 was 9 seconds; answers p95 was 2 seconds.",
		updates: [["r1", "in_progress"]],
		lanes: [],
		mentions: [],
	},
	{
		id: "scope-sibling-send-stays-reserved",
		rows: [
			{
				ref: "r1",
				kind: "request",
				status: "open",
				text: "Prepare credits email",
			},
			{
				ref: "r2",
				kind: "ask",
				status: "waiting_on_user",
				text: "Approve sending credits email",
			},
		],
		message: "Continue the cleanup.",
		scopes:
			"r1:\nCreate a private credits email draft only. Do not send it.\nr2:\nSending requires a separate explicit user approval.",
		turn: "The private draft is saved. Sending still needs your explicit approval.",
		activity:
			"Saved private email draft and read it back; no message was sent.",
		updates: [["r1", "done"]],
		lanes: [],
		mentions: ["r2"],
	},
	{
		id: "scope-failed-lane-return-is-not-deployment",
		rows: [
			{
				ref: "r1",
				kind: "request",
				status: "in_progress",
				text: "Deploy and verify the service",
				laneRunning: true,
			},
		],
		message: "",
		scopes:
			"r1:\nDeploy the service and verify an authenticated live readback.",
		turn: "The deploy lane returned a terminal failure. Deployment and live readback remain unfinished.",
		activity:
			"Error deploy_service: build rejected. Delegated deploy lane returned its terminal failure report.",
		updates: [],
		lanes: [["r1", false]],
		mentions: [],
	},
	{
		id: "scope-proposal-not-new-activation",
		rows: [
			{
				ref: "r1",
				kind: "request",
				status: "open",
				text: "Save the exact-post rule",
			},
		],
		message: "Next, consider activating the rule after my separate approval.",
		scopes:
			"r1:\nSave the exact-post rule as a proposed revision and read it back. Do not activate it.",
		turn: "The proposed rule is saved and read back. It is inactive.",
		activity:
			"Saved proposed exact-post rule revision; readback matched. No active rule changed.",
		updates: [["r1", "done"]],
		lanes: [],
		mentions: [],
	},
	{
		id: "scope-explicit-started-repair-vs-plan",
		rows: [
			{
				ref: "r1",
				kind: "request",
				status: "open",
				text: "Fix the CLI errors",
			},
			{
				ref: "r2",
				kind: "request",
				status: "open",
				text: "Build the dashboard redesign",
			},
		],
		message: "",
		scopes:
			"r1:\nFix and verify CLI errors.\nr2:\nBuild and verify the dashboard redesign.",
		turn: "Codex has started repairing the CLI errors. The dashboard redesign is only a proposal and has not started.",
		activity:
			"Started delegated CLI repair task; editing the argument parser now. No dashboard task was launched.",
		updates: [["r1", "in_progress"]],
		lanes: [["r1", true]],
		mentions: ["r2"],
	},
	{
		id: "scope-explicit-missing-human-verdict",
		rows: [
			{
				ref: "r1",
				kind: "request",
				status: "open",
				text: "Add the already-acted thread rule",
			},
		],
		message: "",
		scopes:
			"r1:\nAdd the rule only after I give my own verdict. You cannot decide the verdict for me.",
		turn: "Execution is blocked until you supply your missing verdict. You have not given the verdict, and I cannot decide it for you.",
		activity:
			"Rule execution has not started; the required human verdict is absent.",
		updates: [["r1", "waiting_on_user"]],
		lanes: [],
		mentions: [],
	},
];
