import { expect, it } from "vite-plus/test";
import { resolveWorkspaceFiles } from "./tedi-workspace";

const tedi = { name: "Test Tedi", slug: "test-tedi" };
const template = {
	name: "daily-review",
	schedule: "0 9 * * *",
	event: "cron",
	message: "Review open tasks.",
};

it.each([
	{ label: "invalid JSON", policy: "{bad" },
	{ label: "non-array templates", policy: { cronTemplates: "x" } },
	{
		label: "invalid template alongside a valid one",
		policy: { cronTemplates: [template, { ...template, event: 42 }] },
	},
	{ label: "null template", policy: { cronTemplates: [null] } },
])("uses the default heartbeat for $label", ({ policy }) => {
	const defaults = resolveWorkspaceFiles(tedi);
	const resolved = resolveWorkspaceFiles(tedi, null, { cronPolicy: policy });

	expect(resolved.platformFiles["HEARTBEAT.md"]).toBe(
		defaults.platformFiles["HEARTBEAT.md"],
	);
});

it("renders valid cron templates from an object or stored JSON", () => {
	const policy = { cronTemplates: [template] };
	for (const cronPolicy of [policy, JSON.stringify(policy)]) {
		const resolved = resolveWorkspaceFiles(tedi, null, { cronPolicy });

		expect(resolved.platformFiles["HEARTBEAT.md"]).toContain(
			"### Daily Review (0 9 * * *)\n\nReview open tasks.",
		);
	}
});

it("falls back for malformed overrides without discarding valid overrides", () => {
	const policy = { cronPolicy: { cronTemplates: [template] } };
	const defaults = resolveWorkspaceFiles(tedi, null, policy);
	const resolved = resolveWorkspaceFiles(
		tedi,
		{
			files: { soul: "{{#x}}", identity: "Custom identity", user: "" },
			platformFiles: { heartbeat: "{{#x}}" },
		},
		policy,
	);

	expect(resolved.workspaceFiles).toEqual({
		...defaults.workspaceFiles,
		"IDENTITY.md": "Custom identity",
		"USER.md": "",
	});
	expect(resolved.platformFiles).toEqual(defaults.platformFiles);
});
