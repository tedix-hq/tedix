import { expect, it, vi } from "vite-plus/test";
import { announceCoreChanges } from "./work-change-signal";

it("reports each sync once without logging Work details or propagating a sync failure", async () => {
	const info = vi.spyOn(console, "info").mockImplementation(() => {});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const organizationWorkRecordSync = vi
			.fn()
			.mockResolvedValueOnce({
				found: true,
				mismatches: [
					{ kind: "wake", id: "private", reason: "extra" },
					{ kind: "wake", id: "private-2", reason: "extra" },
					{ kind: "comment", id: "private-3", reason: "changed" },
				],
			})
			.mockRejectedValueOnce(new TypeError("private"));
		const first = { orgId: "org", workItemId: "first" };
		const second = { orgId: "org", workItemId: "second" };
		const tasks: Promise<unknown>[] = [];
		announceCoreChanges(
			{ WORKSPACE_RUNTIME: { organizationWorkRecordSync } },
			[first, first, second],
			(task) => tasks.push(task),
		);
		await Promise.all(tasks);
		expect(info.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
			{
				event: "organization_work_record_synced",
				organizationId: "org",
				workItemId: "first",
				found: true,
				mismatchCount: 3,
				mismatchCounts: { wake_extra: 2, comment_changed: 1 },
			},
		]);
		expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
			{
				event: "organization_work_record_sync_failed",
				organizationId: "org",
				workItemId: "second",
				exception: { type: "TypeError" },
			},
		]);
	} finally {
		info.mockRestore();
		warn.mockRestore();
	}
});
