import assert from "node:assert/strict";
import { test } from "node:test";
import { workLinkPage } from "./navigation";
import type { RunningTask } from "./status";
import {
	taskNoticeLink,
	type TaskReceipt,
	TaskNotifier,
} from "./task-notifications";

const task = (n: number, title = `Task ${n}`): RunningTask => ({
	itemId: `${n}`.repeat(8),
	title,
	runnerKey: "runner",
	receipt: `${n}-1.json`,
	phase: "running",
});

function notifier() {
	const receipts = new Map<string, TaskReceipt>();
	const tasks = new TaskNotifier((t) => receipts.get(t.receipt ?? ""));
	return { receipts, tasks };
}

test("a run seen running notifies once when its receipt records the end", () => {
	const { receipts, tasks } = notifier();
	const one = task(1);
	receipts.set("1-1.json", { phase: "running" });
	assert.deepEqual(tasks.observe([one], 0), []);

	// Gone from the list before the runner settled it: wait, do not guess.
	assert.deepEqual(tasks.observe([], 1), []);
	receipts.set("1-1.json", { phase: "settled", outcome: "succeeded" });
	assert.deepEqual(tasks.observe([], 2), [
		{
			itemId: one.itemId,
			title: "Task 1",
			organization: undefined,
			workspace: undefined,
			end: "finished",
		},
	]);
	assert.deepEqual(tasks.observe([], 3), []);

	// A status read that briefly shows the finished run again stays quiet.
	assert.deepEqual(tasks.observe([one], 4), []);
	assert.deepEqual(tasks.observe([], 5), []);
});

test("a notice opens the runner’s Work Item while another organization is open", async () => {
	const { receipts, tasks } = notifier();
	const itemId = "31ace919-ea92-486c-92a7-72f703fe4c9c";
	const organization = "org_efd156ae-005b-466f-aa63-90ba70174249";
	tasks.observe([{ ...task(1), itemId, organization, workspace: "connect" }]);
	receipts.set("1-1.json", { phase: "settled", outcome: "succeeded" });
	const [notice] = tasks.observe([]);
	assert.ok(notice);
	const link = await taskNoticeLink(notice, "tedix", async (workspace) => {
		assert.equal(workspace, "connect");
		return [
			{ org: "org-other", slug: "other" },
			{ org: "org-acme", descopeTenantId: organization, slug: "acme" },
		];
	});
	assert.ok(link);
	assert.equal(
		workLinkPage(link, "tedix", "https://other.os.tedix.dev"),
		`https://acme.os.tedix.dev/work/items/${itemId}`,
	);
	assert.equal(
		await taskNoticeLink(notice, "tedix", async () => [{ slug: "other" }]),
		undefined,
	);
});

test("runs that ended before the app saw them, cancelled runs and missing receipts stay quiet", () => {
	const { receipts, tasks } = notifier();
	receipts.set("1-1.json", { phase: "settled", outcome: "succeeded" });
	receipts.set("2-1.json", { phase: "running" });
	receipts.set("3-1.json", { phase: "running" });
	assert.deepEqual(tasks.observe([task(2), task(3)], 0), []);
	receipts.set("2-1.json", { phase: "settled", outcome: "cancelled" });
	receipts.delete("3-1.json");
	assert.deepEqual(tasks.observe([], 1), []);
});

test("each ending names its outcome, and another run of the same item notifies again", () => {
	const { receipts, tasks } = notifier();
	const ends: Record<string, TaskReceipt> = {
		"1-1.json": { phase: "settled", outcome: "waiting_on_user" },
		"2-1.json": { phase: "deferred", outcome: "waiting_on_user" },
		"3-1.json": { phase: "settled", outcome: "failed" },
		"4-1.json": { phase: "settled", outcome: "landed_unverified" },
	};
	const all = [task(1), task(2), task(3), task(4)];
	tasks.observe(all, 0);
	for (const [name, receipt] of Object.entries(ends))
		receipts.set(name, receipt);
	assert.deepEqual(
		tasks.observe([], 1).map((notice) => notice.end),
		["needs-you", "needs-you", "failed", "landed"],
	);

	const again = { ...task(1), receipt: "1-2.json" };
	tasks.observe([again], 2);
	receipts.set("1-2.json", { phase: "settled", outcome: "succeeded" });
	assert.deepEqual(
		tasks.observe([], 3).map((notice) => notice.end),
		["finished"],
	);
});
