const writing = vi.hoisted(() => ({ read: vi.fn(async () => "") }));
vi.mock("./decision-learning", () => ({ readDraftPreferences: writing.read }));
import { beforeEach, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	work: vi.fn(),
	owned: vi.fn(),
	approvals: vi.fn(),
	runtime: vi.fn(),
	preferences: vi.fn(),
	lessons: vi.fn(),
	update: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemsByIds: mocks.work,
}));
vi.mock("@tedix/db/queries/work-items/work-item-lists", () => ({
	listWorkItemsPage: mocks.owned,
}));
vi.mock("@tedix/db/queries/work-items/approval-reads", () => ({
	listTaskMemoryApprovals: mocks.approvals,
}));
vi.mock("@tedix/db/queries/approval-reads", () => ({
	getApprovalRequestsByIds: mocks.runtime,
}));
vi.mock("@tedix/db/queries/memory-graph/fact-search", () => ({
	searchFactsWithVisibility: mocks.preferences,
}));
vi.mock("@tedix/db/queries/memory-graph/agent-lessons", () => ({
	listApprovedAgentLessons: mocks.lessons,
}));
vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	updateFact: mocks.update,
}));
import { readTurnMemory, reconcileTaskMemory } from "./task-memory-state";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
const db = {} as never;
const workId = "11111111-1111-4111-8111-111111111111";
beforeEach(() => {
	vi.resetAllMocks();
	writing.read.mockResolvedValue("");
	mocks.work.mockResolvedValue([]);
	mocks.owned.mockResolvedValue({ data: [], total: 0 });
	mocks.approvals.mockResolvedValue([]);
	mocks.runtime.mockResolvedValue([]);
	mocks.preferences.mockResolvedValue([]);
	mocks.lessons.mockResolvedValue([]);
});
it("does not turn missing source rows into completion", async () => {
	const result = await readTurnMemory(db, "org-fiction", "tedi-fiction", [
		workId,
	]);
	expect(result.tasks).toEqual([]);
	expect(result.unresolvedReferences).toEqual([workId]);
});
it("corrects old transient state from live work while preserving durable preferences", async () => {
	mocks.work.mockResolvedValue([
		{
			id: workId,
			title: "Sample review",
			disposition: "completed",
			deadline: null,
		},
	]);
	const stale = {
		id: "fact",
		organizationId: "org-fiction",
		factType: "technical",
		content: `Work ${workId} is accepted`,
		metadata: { verifyBeforeUse: true },
	} as unknown as MemoryFact;
	await reconcileTaskMemory(db, "org-fiction", [
		stale,
		{
			...stale,
			id: "pref",
			factType: "preference",
			metadata: { verifyBeforeUse: false },
		},
		{ ...stale, id: "foreign", organizationId: "org-other" },
	]);
	expect(mocks.update).toHaveBeenCalledTimes(1);
	expect(mocks.update).toHaveBeenCalledWith(
		db,
		{ organizationId: "org-fiction" },
		"fact",
		expect.objectContaining({
			content: expect.stringContaining("completed"),
			metadata: expect.objectContaining({ verifyBeforeUse: true }),
		}),
		expect.any(Function),
	);
});

it("reads states once and gives each fact only its own tasks", async () => {
	const otherId = "22222222-2222-4222-8222-222222222222";
	const approvalId = "33333333-3333-4333-8333-333333333333";
	mocks.work.mockResolvedValue([
		{ id: workId, title: "First", disposition: "completed", deadline: null },
		{ id: otherId, title: "Second", disposition: "accepted", deadline: null },
	]);
	mocks.approvals.mockResolvedValue([
		{
			id: approvalId,
			workItemId: otherId,
			action: "Send",
			expiresAt: "2026-12-31",
			effectiveStatus: "approved",
			linked: true,
		},
	]);
	const fact = (id: string, content: string) =>
		({
			id,
			organizationId: "org-fiction",
			factType: "technical",
			content,
			metadata: { verifyBeforeUse: true },
		}) as unknown as MemoryFact;
	const first = `work ${workId}: completed; First; deadline=none`;
	const second = `work ${otherId}: accepted; Second; deadline=none\napproval ${approvalId}: approved; Send; deadline=2026-12-31`;
	await reconcileTaskMemory(db, "org-fiction", [
		fact("a", `Work ${workId} is accepted`),
		fact("b", `Work ${otherId} is waiting`),
		fact("both", `Work ${otherId} follows ${workId}`),
		fact("current", first),
	]);
	expect(
		mocks.update.mock.calls.map(([, , id, patch]) => [id, patch.content]),
	).toEqual([
		["a", first],
		["b", second],
		["both", `${second}\n${first}`],
	]);
	for (const read of [mocks.work, mocks.approvals, mocks.runtime])
		expect(read).toHaveBeenCalledTimes(1);
});

it("reads fresh writing preferences only for a canonically assigned person's work", async () => {
	writing.read.mockResolvedValue("Prefer shorter introductions.");
	mocks.work.mockResolvedValue([
		{
			id: workId,
			orgId: "org-fiction",
			title: "Draft support response",
			disposition: "accepted",
			metadata: {},
			accountableOwnerType: "user",
			accountableOwnerId: "mira",
			stewardType: "tedi",
			stewardId: "tedi-fiction",
		},
	]);
	const result = await readTurnMemory(db, "org-fiction", "tedi-fiction", [
		workId,
	]);
	expect(writing.read).toHaveBeenCalledWith(db, "org-fiction", "mira");
	expect(result.preferences).toContainEqual({
		id: "decision-learning:mira",
		content: "Prefer shorter introductions.",
	});
	mocks.work.mockResolvedValue([
		{
			id: workId,
			metadata: {},
			accountableOwnerType: "user",
			accountableOwnerId: "mira",
			stewardType: "tedi",
			stewardId: "other-tedi",
		},
	]);
	writing.read.mockClear();
	await readTurnMemory(db, "org-fiction", "tedi-fiction", [workId]);
	expect(writing.read).not.toHaveBeenCalledWith(db, "org-fiction", "mira");
});
