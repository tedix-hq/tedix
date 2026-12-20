import type {
	WorkMapItem,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import { describe, expect, it } from "vite-plus/test";
import { inProgressRows } from "./work-in-progress-rows";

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

describe("inProgressRows", () => {
	it("keeps proposed work out and puts waiting and stalled work ahead of running attempts", () => {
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
				item("active", { attemptState: "retrying" }),
			],
		};

		expect(inProgressRows(map, "viewer")).toMatchObject([
			{ id: "needs-answer", group: "waiting", interactionId: "question" },
			{ id: "quiet", group: "stuck", reason: stalled.reason },
			{ id: "active", group: "working" },
		]);
		expect(inProgressRows(map, "someone-else")[0]).toMatchObject({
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
		const readiness = new Map([
			["unavailable", { ready: false, reason: null }],
			["blocked", { ready: false, reason: "No runner can start this." }],
			["ready", { ready: true, reason: null }],
		]);

		expect(inProgressRows(map, undefined, readiness)).toMatchObject([
			{
				id: "checking",
				group: "queued",
				reason: "Checking whether it can start.",
			},
			{ id: "unavailable", group: "queued", reason: blocked.reason },
			{ id: "blocked", group: "queued", reason: "No runner can start this." },
			{
				id: "ready",
				group: "ready",
				reason: "Waiting for Local agent to pick it up.",
			},
		]);
	});
});
