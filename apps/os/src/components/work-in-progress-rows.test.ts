import type {
	WorkMapItem,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import { describe, expect, it } from "vite-plus/test";
import { inProgressRows } from "./work-in-progress-rows";
import type { QueuedCheck } from "./work-wait-reasons";

function item(id: string, fields: Partial<WorkMapItem> = {}): WorkMapItem {
	return {
		id,
		title: id,
		disposition: "accepted",
		priority: "normal",
		parentId: null,
		projectId: null,
		objectiveId: null,
		executor: "t3",
		attemptState: null,
		lastEventAt: null,
		signals: [],
		...fields,
	};
}

type NotReady = Exclude<QueuedCheck["state"], "ready">;
function notReady(state: NotReady, detail: string): QueuedCheck {
	return { state, ready: false, reasons: [{ code: state, detail }] };
}

describe("inProgressRows", () => {
	it("says why work waits without the times, ids and commands runners read", () => {
		const reason = (state: NotReady, detail: string) =>
			inProgressRows(
				{ items: [item("task")] },
				undefined,
				new Set(),
				new Map([["task", notReady(state, detail)]]),
			)[0]?.reason;

		expect(
			reason(
				"not_before",
				"Waits for its start date, 2099-12-01T09:00:00.000Z. No runner starts it earlier; clear or change the start date to start it sooner.",
			),
		).toBe("Scheduled to start Tue Dec 1 2099.");
		expect(
			reason(
				"not_before",
				"Waiting until 2099-12-01T09:00:00.000Z. The provider limit resets then.",
			),
		).toBe(
			"Will be tried again on Tue Dec 1 2099: The provider limit resets then.",
		);
		expect(
			reason(
				"not_before",
				"Waiting. EU database credentials are missing. Update the Work when the blocker clears.",
			),
		).toBe("Paused: EU database credentials are missing.");
		expect(reason("not_before", "The EU database is not ordered")).toBe(
			"Paused: The EU database is not ordered.",
		);
		expect(
			reason("not_before", "Waiting for Work 1f2e (Order the EU database)"),
		).toBe("Waiting for “Order the EU database” to finish.");
		expect(
			reason(
				"evaluation_required",
				"Reassignment is waiting on question 1f2e. To withdraw it, run tedix work interaction-cancel 1f2e",
			),
		).toBe("Waiting for someone to answer a question.");
	});

	it("names the owner's pause, and the review when held work is finished", () => {
		const pause = "Its owner paused it, so no agent will start it.";
		const held: WorkMapSignal = {
			kind: "held",
			reason: pause,
			since: null,
			actor: { type: "unassigned" },
		};
		const row = (check?: QueuedCheck) =>
			inProgressRows(
				{ items: [item("task", { signals: [held] })] },
				undefined,
				new Set(),
				check && new Map([["task", check]]),
			)[0]!;

		expect(row()).toMatchObject({ reason: pause, summary: pause });
		expect(
			row(
				notReady(
					"evaluation_required",
					"A dispatch plan holds this Work; its coordinator or a new dispatch plan releases it.",
				),
			),
		).toMatchObject({ reason: pause, summary: pause });
		expect(
			row(
				notReady(
					"evaluation_required",
					"Handed in. Waiting on 1f2e for approval by 2099-12-01T09:00:00.000Z.",
				),
			),
		).toMatchObject({
			reason: "Finished and waiting for approval.",
			summary: undefined,
		});
	});

	it("counts as running exactly the work in the running list", () => {
		const waiting: WorkMapSignal = {
			kind: "waiting_on_person",
			reason: "Needs an answer.",
			since: null,
			actor: { type: "user", id: "viewer" },
			interactionId: "question",
		};
		const stalled: WorkMapSignal = {
			kind: "stalled",
			reason: "The agent stopped reporting.",
			since: null,
			actor: { type: "unassigned" },
		};
		const map = {
			items: [
				item("proposed", { disposition: "proposed" }),
				item("needs-answer", {
					attemptState: "running",
					signals: [stalled, waiting],
				}),
				item("quiet", { attemptState: "running", signals: [stalled] }),
				item("active", { attemptState: "running", signals: [waiting] }),
			],
		};
		const running = new Set(["active"]);

		expect(inProgressRows(map, "viewer", running)).toMatchObject([
			{ id: "needs-answer", group: "waiting", interactionId: "question" },
			{ id: "quiet", group: "stuck", reason: stalled.reason },
			{ id: "active", group: "working" },
		]);
		expect(inProgressRows(map, "someone-else", running)[0]).toMatchObject({
			id: "needs-answer",
			group: "stuck",
			reason: stalled.reason,
		});
	});

	it("keeps work queued until readiness passes and falls back when a check fails", () => {
		const blocked: WorkMapSignal = {
			kind: "blocked",
			reason: "Waiting for a dependency.",
			since: null,
			actor: { type: "unassigned" },
		};
		const map = {
			items: [
				item("checking"),
				item("unavailable", { signals: [blocked] }),
				item("blocked"),
				item("ready"),
			],
		};
		const readiness = new Map<string, QueuedCheck | null>([
			["unavailable", null],
			["blocked", notReady("capability_blocked", "Missing capability gpu")],
			["ready", { state: "ready", ready: true, reasons: [] }],
		]);

		expect(inProgressRows(map, undefined, new Set(), readiness)).toMatchObject([
			{
				id: "checking",
				group: "queued",
				reason: "Checking whether it can start.",
			},
			{ id: "unavailable", group: "queued", reason: blocked.reason },
			{
				id: "blocked",
				group: "queued",
				reason: "Waiting for an agent with this access: gpu.",
			},
			{
				id: "ready",
				group: "ready",
				reason: "Waiting for Local agent to pick it up.",
			},
		]);
	});
});
