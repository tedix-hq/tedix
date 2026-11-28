import { describe, expect, it } from "vite-plus/test";
import {
	appLabel,
	plainApprovalDetail,
	plainApprovalTitle,
	plainExecutionError,
	plainToolTitle,
} from "./approval-titles";

describe("plainApprovalTitle", () => {
	it.each([
		[
			"example-unified:tedi_146194__run_skill_workflow",
			{ args: { skillSlug: "weekly-sales-report" } },
			"Run skill: Weekly sales report in Example",
		],
		[
			"example-unified:tedi_146194__run_skill_workflow",
			null,
			"Run a skill in Example",
		],
		// The gateway's retry note never reaches the title, in either wording.
		[
			"Approve example-unified:tedi_146194__run_skill_workflow. After deciding in Tedix OS, retry the identical call with approvalRequestId.",
			null,
			"Run a skill in Example",
		],
		[
			"Create api key. Nothing has run yet; approving allows one identical retry of this call.",
			null,
			"Create api key",
		],
		[
			"Approve Kernel write: google_gmail.create_draft on google-gmail-tedix",
			null,
			"Create draft in Google Gmail",
		],
		["Run work.create_work_items", { appSlug: "tedix" }, "Create work items"],
		["Run projects.create_factory…", null, "Create factory"],
		["repo_commit", { appSlug: "repo" }, "Repo commit"],
		["", { toolName: "connections.update_role" }, "Update role"],
		[
			"Run tedi turn. In tedix unified for Alex Example (Tedix). Only an owner can run this tool. Nothing has run yet; approving runs this exact call once.",
			{ appSlug: "tedix-unified", toolId: "cto__run_tedi_turn" },
			"Run tedi turn",
		],
		[
			"Update item e2fb4691-0d31-40ad-b65d-5d652227f0e1",
			{ appSlug: "tedix-unified" },
			"Update item",
		],
		[
			"e2fb4691-0d31-40ad-b65d-5d652227f0e1",
			{ appSlug: "tedix-unified", toolId: "cto__run_tedi_turn" },
			"Run tedi turn",
		],
	])("formats %s", (title, payload, expected) => {
		expect(plainApprovalTitle(title, payload)).toBe(expected);
	});

	it("keeps titles that already read as sentences", () => {
		for (const title of [
			"Create work items — title: Prepare the October report",
			"Commit 2 file(s) to example/repo@main (base main)",
			"Draft the Example GmbH invoice.",
		])
			expect(plainApprovalTitle(title, { toolName: "x.y" })).toBe(title);
	});
});

describe("plainToolTitle", () => {
	it("splits camelCase and drops namespaces", () => {
		expect(plainToolTitle("crm.createContactNote")).toBe("Create contact note");
		expect(plainToolTitle("cto__run_tedi_turn")).toBe("Run tedi turn");
	});
});

describe("plainApprovalDetail", () => {
	it("rewrites gateway context, hides raw Tool slugs, and drops raw UUIDs", () => {
		expect(
			plainApprovalDetail("In tedix unified for Alex Example (Tedix)."),
		).toBe("For Alex Example");
		expect(
			plainApprovalDetail("In google gmail tedix for Alex Example (Tedix)."),
		).toBe("In Google Gmail for Alex Example");
		expect(plainApprovalDetail("Tool: cto__run_tedi_turn")).toBeNull();
		expect(
			plainApprovalDetail("Target: e2fb4691-0d31-40ad-b65d-5d652227f0e1"),
		).toBeNull();
		expect(plainApprovalDetail("Title: Q4 plan")).toBe("Title: Q4 plan");
	});
});

describe("plainExecutionError", () => {
	it("formats unavailable tool errors in plain English without raw slugs", () => {
		expect(
			plainExecutionError(
				'Tool "cto__run_tedi_turn" is no longer available on tedix-unified',
				"Tedix",
			),
		).toBe(
			"This action is no longer available in Tedix. The action did not run.",
		);
		expect(
			plainExecutionError(
				"Failed for e2fb4691-0d31-40ad-b65d-5d652227f0e1",
				null,
			),
		).toBe("Failed: Failed for");
	});
});

describe("appLabel", () => {
	it("names apps without routing suffixes", () => {
		expect(appLabel("google-drive-tedix")).toBe("Google Drive");
		expect(appLabel("tedix-unified")).toBe("Tedix");
		expect(appLabel(null)).toBeNull();
	});
});
