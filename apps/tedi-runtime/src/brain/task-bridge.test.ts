import type { TaskIntent } from "@tedix/context-core/types";
import { describe, expect, it, mock } from "bun:test";
import {
	classifyTaskIntent,
	promoteWorkItems,
	type WorkItemPromotionStore,
} from "./task-bridge.js";

function intent(overrides: Partial<TaskIntent>): TaskIntent {
	return {
		title: "Ship the migration",
		kind: "follow_up",
		source: "observer",
		confidence: 0.9,
		requiresConfirmation: false,
		evidence: [],
		...overrides,
	};
}

type PromotionOptions = Parameters<typeof promoteWorkItems>[0];
type CreateInput = Parameters<
	PromotionOptions["platform"]["createWorkItem"]
>[0];

function setup() {
	const sessionsByKey = new Map<string, string | undefined>();
	const store: WorkItemPromotionStore = {
		has: async (key) => sessionsByKey.has(key),
		add: async (key, _ref, sessionKey) => {
			sessionsByKey.set(key, sessionKey);
		},
		countForSession: async (sessionKey) =>
			[...sessionsByKey.values()].filter((session) => session === sessionKey)
				.length,
	};
	const createWorkItem = mock(async ({ title }: CreateInput) => ({
		id: `work:${title}`,
		title,
	}));
	const platform = { createWorkItem } as PromotionOptions["platform"];
	const warn = mock((_message: string, _error?: unknown) => {});
	const promote = (
		taskIntents: TaskIntent[],
		options: Pick<PromotionOptions, "maxPromotionsPerTurn" | "sessionCap"> = {},
	) =>
		promoteWorkItems({
			taskIntents,
			store,
			platform,
			sessionKey: "test-session",
			logger: { log() {}, warn },
			...options,
		});
	const createdTitles = () =>
		createWorkItem.mock.calls.map(([input]) => input.title);

	return { promote, store, createWorkItem, createdTitles, warn };
}

describe("classifyTaskIntent", () => {
	it("does not promote an owned task without sufficient confidence or confirmation", () => {
		expect(
			classifyTaskIntent(intent({ ownerHint: "self", confidence: 0.2 })).action,
		).toBe("ignore");
		expect(
			classifyTaskIntent(
				intent({ ownerHint: "self", requiresConfirmation: true }),
			).action,
		).toBe("working_memory");
	});

	it.each([
		{ dueHint: "2026-07-01" },
		{ deadlineHint: "Friday" },
	] satisfies Partial<TaskIntent>[])(
		"recognizes a date commitment without an owner: %j",
		(hint) => {
			expect(classifyTaskIntent(intent(hint)).action).toBe(
				"external_candidate",
			);
		},
	);
});

describe("promoteWorkItems", () => {
	it("hands off an owned delegation and leaves speculation in memory", async () => {
		const { promote, createWorkItem } = setup();
		const result = await promote([
			intent({ title: "Maybe run a smoke test", confidence: 0.99 }),
			intent({ title: "Consider a fallback", kind: "candidate" }),
			intent({ title: "Delegate later", kind: "delegation" }),
			intent({
				kind: "delegation",
				ownerHint: "self",
				evidence: ["I’ll ship it"],
			}),
		]);

		expect(createWorkItem.mock.calls).toEqual([
			[
				expect.objectContaining({
					title: "Ship the migration",
					sourceSessionKey: "test-session",
					provenance: expect.objectContaining({ evidence: ["I’ll ship it"] }),
					metadata: expect.objectContaining({ ownerHint: "self" }),
				}),
			],
		]);
		expect(result).toMatchObject({ detected: 4, externalCandidates: 1 });
	});

	it("only creates the highest-confidence tasks when the turn is over budget", async () => {
		const { promote, createdTitles } = setup();
		const result = await promote([
			intent({ title: "A", confidence: 0.7, ownerHint: "cto" }),
			intent({ title: "B", confidence: 0.99, ownerHint: "cto" }),
			intent({ title: "C", confidence: 0.8, ownerHint: "cto" }),
			intent({ title: "D", confidence: 0.95, ownerHint: "cto" }),
		]);

		expect(createdTitles().sort()).toEqual(["B", "C", "D"]);
		expect(result.deferred).toBe(1);
	});

	it("defers tasks once earlier turns have used the session budget", async () => {
		const { promote, createdTitles } = setup();
		const options = { sessionCap: 2 };

		await promote([intent({ title: "First turn", ownerHint: "cto" })], options);
		const result = await promote(
			[
				intent({ title: "Second turn", confidence: 0.95, ownerHint: "cto" }),
				intent({ title: "Over budget", ownerHint: "cto" }),
			],
			options,
		);

		expect(createdTitles()).toEqual(["First turn", "Second turn"]);
		expect(result.deferred).toBe(1);
	});

	it("does not create another Work Item when a task is restated", async () => {
		const { promote, createdTitles } = setup();
		await promote([intent({ ownerHint: "cto" })]);
		const result = await promote([
			intent({
				title: "  SHIP  the migration. ",
				kind: "candidate",
				ownerHint: "cto",
			}),
		]);

		expect(createdTitles()).toEqual(["Ship the migration"]);
		expect(result).toMatchObject({ promoted: 0, deferred: 0 });
	});

	it("still enforces the turn cap when the session count fails", async () => {
		const { promote, store, createdTitles, warn } = setup();
		const error = new Error("count unavailable");
		store.countForSession = async () => {
			throw error;
		};

		await promote(
			[
				intent({ ownerHint: "cto" }),
				intent({ title: "Run smoke test", confidence: 0.8, ownerHint: "cto" }),
			],
			{ maxPromotionsPerTurn: 1 },
		);

		expect(createdTitles()).toEqual(["Ship the migration"]);
		expect(warn).toHaveBeenCalledWith(expect.any(String), error);
	});

	it("reports a failed creation and returns the ref for the next successful task", async () => {
		const { promote, createWorkItem, warn } = setup();
		const error = new Error("Work API unavailable");
		createWorkItem.mockRejectedValueOnce(error).mockResolvedValueOnce({
			id: "work-123",
			title: "Canonical title",
		});

		const result = await promote([
			intent({ confidence: 0.99, ownerHint: "cto", idempotencyKey: "failed" }),
			intent({
				title: "Run smoke test",
				ownerHint: "cto",
				idempotencyKey: "smoke",
			}),
		]);

		expect(warn).toHaveBeenCalledWith(expect.any(String), error);
		expect(result.promoted).toBe(1);
		expect(result.refs).toEqual({
			smoke: {
				id: "work-123",
				title: "Canonical title",
				sourceIntentId: "smoke",
			},
		});
	});

	it("sends canonical dates to Work and preserves unschedulable hints in metadata", async () => {
		const { promote, createWorkItem } = setup();
		await promote([
			intent({
				title: "Finish the smoke test",
				kind: "deadline",
				dueHint: "today",
				deadlineHint: "within 90 seconds",
			}),
			intent({
				title: "Ship before the cutoff",
				kind: "deadline",
				dueHint: "2026-08-26T09:00:00Z",
				deadlineHint: "2026-08-27 12:00 UTC",
			}),
		]);

		expect(createWorkItem.mock.calls.map(([input]) => input)).toEqual([
			expect.objectContaining({
				title: "Finish the smoke test",
				dueDate: undefined,
				deadline: undefined,
				metadata: expect.objectContaining({
					dueHint: "today",
					deadlineHint: "within 90 seconds",
				}),
			}),
			expect.objectContaining({
				title: "Ship before the cutoff",
				dueDate: "2026-08-26T09:00:00.000Z",
				deadline: "2026-08-27T12:00:00.000Z",
			}),
		]);
	});
});
