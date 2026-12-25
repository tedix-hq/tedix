import { describe, expect, it, mock } from "bun:test";
import { parseOptions } from "./calendar-coordinator-options";
import {
	installAssets,
	type InstallerClient,
} from "./install-calendar-coordinator";
const ORG = "11111111-1111-4111-8111-111111111111";
const WORKER = "22222222-2222-4222-8222-222222222222";
const options = parseOptions([
	"--api-url",
	"https://api.tedix.dev",
	"--organization",
	ORG,
	"--worker",
	WORKER,
	"--google-provider",
	"google-calendar-provider",
	"--google-calendars",
	"2",
	"--apply",
	"--reviewed",
	"--review-reason",
	"Reviewed authority, workflow and failure handling",
]);
const assets = {
	content:
		"---\nname: calendar-coordinator\ncapabilities:\n  network: false\n  mcp:\n    os: [reconcile_calendar_subscription]\n---\n# Coordinate calendars",
	workflow: "export default { async run() {} };",
};
function harness() {
	const write = mock(async () => {
		throw new Error("Unexpected installation write");
	});
	const worker = {
		id: WORKER,
		organizationId: ORG,
		name: "Calendar worker",
		status: "active",
		retiredAt: null,
	};
	const provider = {
		appId: "google-calendar-provider",
		enabled: true,
		connectionType: "oauth",
		supportedScopes: ["user"],
		availableScopes: ["https://www.googleapis.com/auth/calendar"],
	};
	const api = {
		tedis: { get: async () => worker },
		connections: { listProviders: async () => ({ data: [provider] }) },
		apps: {
			getBySlugWithTools: async () => ({
				app: { id: "app", slug: "tedix" },
				tools: [
					{
						id: "tool",
						toolId: "reconcile_calendar_subscription",
						config: { endpoint: "calendarCoordinator/reconcileSubscription" },
						enabled: true,
					},
				],
			}),
		},
		skills: {
			listByOrg: async () => ({ entries: [], total: 0 }),
			record: write,
			improve: write,
		},
		osWorkspaces: {
			blueprints: {
				list: async () => ({ items: [], truncated: false }),
				create: write,
				revise: write,
				publish: write,
			},
		},
	};
	return {
		worker,
		provider,
		write,
		client: api as unknown as InstallerClient,
	};
}
describe("calendar coordinator asset installation", () => {
	it.each([
		"wrong organization",
		"retired worker",
		"read-only provider grant",
		"disabled provider",
	] as const)("rejects %s before writes", async (mode) => {
		const h = harness();
		if (mode === "wrong organization") h.worker.organizationId = "other";
		if (mode === "retired worker") h.worker.status = "retired";
		if (mode === "read-only provider grant")
			h.provider.availableScopes = [
				"https://www.googleapis.com/auth/calendar.readonly",
			];
		if (mode === "disabled provider") h.provider.enabled = false;
		await expect(installAssets(options, assets, h.client)).rejects.toThrow();
		expect(h.write).not.toHaveBeenCalled();
	});
});
