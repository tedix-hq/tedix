import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	ActivityFeedItemSchema,
	type ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import { setOsFormattingPreferences } from "@/lib/format";
import {
	activityDays,
	activityHeadline,
	activityStatus,
	collapseActivity,
	matchesActivityWho,
	stalledCauses,
} from "./feed-timeline";

afterEach(() => setOsFormattingPreferences({ locale: null, timezone: null }));

const item = (patch: Partial<ActivityFeedItem>): ActivityFeedItem =>
	ActivityFeedItemSchema.parse({
		id: "work:1",
		actor: "Cedar",
		sentence: "Cedar filed 3 receipts for October.",
		source: "/work/items/1",
		projectId: null,
		workItemId: null,
		tediId: null,
		kind: "work",
		classId: "work:work.completed",
		importance: "low",
		at: "2026-10-26T09:00:00.000Z",
		dueAt: null,
		needsAction: false,
		stalled: false,
		done: true,
		explanation: "",
		reactions: [],
		...patch,
	});

describe("activity timeline", () => {
	it("splits a headline from at most one added line and skips receipt boilerplate", () => {
		expect(
			activityHeadline(
				item({
					sentence:
						"Reconciler found an €840 quantity mismatch. 500 invoiced, 480 received.",
				}),
			),
		).toEqual({
			headline: "Reconciler found an €840 quantity mismatch.",
			detail: "500 invoiced, 480 received.",
		});
		expect(
			activityHeadline(
				item({
					sentence: "On-call could not reach the status page.",
					explanation:
						"On-call could not reach the status page. It retries in 30 minutes.\n\nRecorded in the linked Work history.",
				}),
				["Recorded in the linked Work history."],
			),
		).toEqual({
			headline: "On-call could not reach the status page.",
			detail: "It retries in 30 minutes.",
		});
		expect(
			activityHeadline(
				item({ explanation: "Recorded in the linked Work history." }),
				["Recorded in the linked Work history."],
			).detail,
		).toBe("");
	});

	it("sorts people, tedis, apps and shipped work into their chips", () => {
		const person = item({ actorIdentity: { type: "user", id: "morgan" } });
		const tedi = item({ tediId: "11111111-1111-4111-8111-111111111111" });
		const agent = item({
			actorIdentity: { type: "external_agent", id: null, harness: "codex" },
		});
		const app = item({ actorIdentity: { type: "system" }, done: false });
		expect(matchesActivityWho(person, "people")).toBe(true);
		expect(matchesActivityWho(tedi, "tedis")).toBe(true);
		expect(matchesActivityWho(agent, "tedis")).toBe(true);
		expect(matchesActivityWho(app, "apps")).toBe(true);
		expect(matchesActivityWho(app, "shipped")).toBe(false);
		expect(matchesActivityWho(person, "shipped")).toBe(true);
		expect(matchesActivityWho(app, "all")).toBe(true);
	});

	it("marks finished and failed outcomes, never a pending decision", () => {
		expect(activityStatus(item({ kind: "result" }))?.tone).toBe("success");
		expect(
			activityStatus(item({ kind: "result", done: false, stalled: true }))
				?.tone,
		).toBe("error");
		expect(
			activityStatus(item({ classId: "work:attempt.failed", done: false }))
				?.label,
		).toBe("Needs you");
		expect(activityStatus(item({}))).toBeNull();
		expect(
			activityStatus(item({ kind: "decision", needsAction: true })),
		).toBeNull();
	});

	it("shows a partial result as amber Partly done, keeping red for real failures", () => {
		const result = (resultOutcome: ActivityFeedItem["resultOutcome"]) =>
			activityStatus(
				item({ kind: "result", done: false, stalled: true, resultOutcome }),
			);
		expect(result("partial")).toEqual({
			tone: "warning",
			label: "Partly done",
		});
		expect(result("expired")).toEqual({ tone: "warning", label: "Paused" });
		expect(result("cancelled")).toEqual({ tone: "neutral", label: "Stopped" });
		expect(result("waiting_on_user")).toEqual({
			tone: "neutral",
			label: "Waiting on a person",
		});
		expect(result("failed")).toEqual({ tone: "error", label: "Didn't finish" });
	});

	it("cleans codes and ids out of older stored headlines and detail lines", () => {
		const story = activityHeadline(
			item({
				kind: "result",
				sentence:
					"partial_result Delegated tedi reported Outcome: needs_follow_up.",
				explanation:
					"Failed: partial_result\n\nUpdate skill 7d2e9b14-6a03-4c8f-b1d2-5e9f0a3c8b67 with the new schedule.",
			}),
		);
		expect(story).toEqual({
			headline: "Delegated tedi reported needs follow-up.",
			detail: "Update skill with the new schedule.",
		});
	});

	it("groups by day newest first and folds three repeated events into one row", () => {
		const now = new Date("2026-10-26T15:00:00.000Z");
		const commits = [0, 1, 2].map((n) =>
			item({
				id: `commit:${n}`,
				actor: "Codex",
				sentence: `Codex shipped fix ${n}.`,
				at: `2026-10-25T1${n}:00:00.000Z`,
			}),
		);
		const days = activityDays(
			[
				...commits,
				item({ id: "today", at: "2026-10-26T08:00:00.000Z" }),
				item({ id: "old", at: "2026-10-20T08:00:00.000Z" }),
			],
			"UTC",
			now,
			"en-US",
		);
		expect(days.map((d) => d.label)).toEqual([
			"Today",
			"Yesterday",
			"Tue, Oct 20",
		]);
		const yesterday = collapseActivity(days[1]!.items);
		expect(yesterday).toHaveLength(1);
		expect(yesterday[0]).toMatchObject({ kind: "group", actor: "Codex" });
		expect(
			yesterday[0]!.kind === "group" && yesterday[0]!.items.map((i) => i.id),
		).toEqual(["commit:2", "commit:1", "commit:0"]);
		expect(collapseActivity(commits.slice(0, 2))).toHaveLength(2);
		expect(
			collapseActivity([
				commits[0]!,
				{ ...commits[1]!, needsAction: true },
				commits[2]!,
			]).every((entry) => entry.kind === "item"),
		).toBe(true);
	});

	it("folds the steps one task took into its newest step, wherever they sit", () => {
		const step = (id: string, classId: string, at: string) =>
			item({
				id,
				classId,
				at,
				workItemId: "11111111-1111-4111-8111-111111111111",
				done: false,
			});
		const list = [
			step("updated", "work:comment", "2026-10-26T12:00:00.000Z"),
			step("started", "work:attempt.started", "2026-10-26T11:00:00.000Z"),
			item({ id: "other", actor: "Birch", at: "2026-10-26T10:30:00.000Z" }),
			step("accepted", "work:work.accepted", "2026-10-26T10:00:00.000Z"),
			// A finished task, a result and a row that needs the person stay their own rows.
			{
				...step("done", "work:work.completed", "2026-10-26T09:30:00.000Z"),
				done: true,
			},
			item({
				id: "result",
				kind: "result",
				workItemId: "11111111-1111-4111-8111-111111111111",
			}),
			{
				...step("ask", "work:blocked", "2026-10-26T09:00:00.000Z"),
				needsAction: true,
			},
		];
		const entries = collapseActivity(list);
		expect(
			entries.map((entry) =>
				entry.kind === "group"
					? [entry.by, ...entry.items.map((i) => i.id)]
					: entry.item.id,
			),
		).toEqual([
			["task", "updated", "started", "accepted"],
			"other",
			"done",
			"result",
			"ask",
		]);
	});

	it("shows repeated stalled records as one cause with a count, newest cause first", () => {
		const file = "11111111-1111-4111-8111-111111111111";
		const ledger = "22222222-2222-4222-8222-222222222222";
		const paused = (n: number, summary?: string) =>
			item({
				id: `attempt:${n}`,
				kind: "result",
				classId: "tedi:result:expired",
				resultOutcome: "expired",
				workItemId: file,
				sentence: "Workspace file — paused before finishing.",
				attachment: { title: "Workspace file", summary },
				at: `2026-10-2${n}T09:00:00.000Z`,
				stalled: true,
				done: false,
				explanation: "The linked attempt records this outcome.",
			});
		const causes = stalledCauses([
			paused(1),
			paused(3),
			paused(2, "Could not open budget.xlsx: the file is locked."),
			// The Work event for the same pause is the same cause, not a fourth pause.
			item({
				id: "work:expired",
				classId: "work:attempt.expired",
				workItemId: file,
				sentence: "Workspace file needs a fresh attempt.",
				at: "2026-10-23T09:00:01.000Z",
				stalled: true,
				done: false,
			}),
			// The same Work Item failing is a different cause.
			item({
				id: "attempt:failed",
				kind: "result",
				classId: "tedi:result:failed",
				resultOutcome: "failed",
				workItemId: file,
				sentence: "Workspace file — Didn't finish.",
				attachment: { title: "Workspace file" },
				at: "2026-10-20T09:00:00.000Z",
				stalled: true,
				done: false,
			}),
			item({
				id: "work:ledger",
				classId: "work:attempt.failed",
				workItemId: ledger,
				sentence: "March ledger needs another look.",
				explanation:
					"The bank export was empty.\n\nRecorded in the linked Work history.",
				at: "2026-10-24T09:00:00.000Z",
				stalled: true,
				done: false,
			}),
		]);
		expect(
			causes.map(({ cause, target, times, report, items }) => ({
				cause,
				target,
				times,
				report,
				ids: items.map((i) => i.id),
			})),
		).toEqual([
			{
				cause: "failed",
				target: "March ledger",
				times: 1,
				report: "The bank export was empty.",
				ids: ["work:ledger"],
			},
			{
				cause: "expired",
				target: "Workspace file",
				times: 3,
				report: "Could not open budget.xlsx: the file is locked.",
				ids: ["work:expired", "attempt:3", "attempt:2", "attempt:1"],
			},
			{
				cause: "failed",
				target: "Workspace file",
				times: 1,
				report: "",
				ids: ["attempt:failed"],
			},
		]);
		// Without a Work Item, the same actor posting the same line is one cause.
		const alarm = (id: string, actor = "Tedix") =>
			item({
				id,
				actor,
				kind: "result",
				sentence: "Decisions cleanup has not run for over 2 h",
				stalled: true,
				done: false,
			});
		expect(
			stalledCauses([alarm("a"), alarm("b"), alarm("c", "Cedar")]).map((c) => [
				c.cause,
				c.times,
			]),
		).toEqual([
			["other", 2],
			["other", 1],
		]);
	});

	it("labels days and outcome chips in Spanish for a Spanish reader", () => {
		setOsFormattingPreferences({ locale: "es-ES", timezone: null });
		const now = new Date("2026-10-26T15:00:00.000Z");
		const days = activityDays(
			[
				item({ id: "today", at: "2026-10-26T08:00:00.000Z" }),
				item({ id: "yesterday", at: "2026-10-25T08:00:00.000Z" }),
				item({ id: "old", at: "2026-10-20T08:00:00.000Z" }),
			],
			"UTC",
			now,
			"es-ES",
		);
		expect(days.map((d) => d.label)).toEqual([
			"Hoy",
			"Ayer",
			new Intl.DateTimeFormat("es-ES", {
				weekday: "short",
				month: "short",
				day: "numeric",
				timeZone: "UTC",
			}).format(new Date("2026-10-20T12:00:00Z")),
		]);
		expect(activityStatus(item({ kind: "result" }))).toEqual({
			tone: "success",
			label: "Terminado",
		});
		expect(
			activityStatus(item({ kind: "result", done: false, stalled: true })),
		).toEqual({ tone: "error", label: "No terminó" });
		expect(
			activityStatus(
				item({ kind: "result", done: false, resultOutcome: "partial" }),
			),
		).toEqual({ tone: "warning", label: "Hecho en parte" });
		expect(
			activityHeadline(
				item({
					sentence: "partial_result El tedi informó Outcome: needs_follow_up.",
				}),
			).headline,
		).toBe("El tedi informó necesita seguimiento.");
		expect(
			activityStatus(item({ classId: "work:attempt.failed", done: false }))
				?.label,
		).toBe("Necesita tu atención");
	});
});
