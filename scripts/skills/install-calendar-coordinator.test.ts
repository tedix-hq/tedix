import { describe, expect, it, mock } from "bun:test";
import {
	installAssets,
	installPlan,
	parseOptions,
	type InstallerClient,
} from "./install-calendar-coordinator";
const ORG = "11111111-1111-4111-8111-111111111111";
const WORKER = "22222222-2222-4222-8222-222222222222";
const SKILL = "33333333-3333-4333-8333-333333333333";
const BLUEPRINT = "44444444-4444-4444-8444-444444444444";
const REVISION = "55555555-5555-4555-8555-555555555555";
const baseArgs = [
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
];
const applyArgs = [
	...baseArgs,
	"--apply",
	"--reviewed",
	"--review-reason",
	"Reviewed authority, workflow and failure handling",
];
const assets = {
	content:
		"---\nname: calendar-coordinator\ncapabilities:\n  network: false\n  mcp:\n    os: [reconcile_calendar_subscription]\n---\n# Coordinate calendars",
	workflow: "export default { async run() {} };",
};
function harness() {
	const calls: string[] = [];
	let currentDefinition: unknown;
	const options = parseOptions(applyArgs);
	const entry = {
		id: SKILL,
		organizationId: ORG,
		tediId: WORKER,
		slug: options.slug,
		revision: 1,
		lifecycleState: "draft",
		content: assets.content,
		files: { "scripts/workflow.ts": assets.workflow },
		toolIds: ["tool"],
	};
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
		tedis: { get: mock(async () => worker) },
		connections: { listProviders: mock(async () => ({ data: [provider] })) },
		apps: {
			getBySlugWithTools: mock(async () => ({
				app: { id: "app", slug: "tedix" },
				tools: [
					{
						id: "tool",
						toolId: "reconcile_calendar_subscription",
						config: { endpoint: "calendarCoordinator/reconcileSubscription" },
						enabled: true,
					},
				],
			})),
		},
		skills: {
			listByOrg: mock(async () => ({
				entries: [] as { slug: string }[],
				total: 0,
			})),
			record: mock(async (_input: unknown) => {
				calls.push("record");
				return { entry };
			}),
			improve: mock(async (_input: unknown) => {
				calls.push("improve");
				entry.lifecycleState = "active";
				entry.revision++;
				return { entry };
			}),
			get: mock(async () => {
				calls.push("getSkill");
				return { entry };
			}),
		},
		osWorkspaces: {
			blueprints: {
				list: mock(async () => ({
					items: [] as { name: string }[],
					truncated: false,
				})),
				create: mock(async () => {
					calls.push("createBlueprint");
					return {
						blueprint: {
							id: BLUEPRINT,
							organizationId: ORG,
							status: "draft",
							name: installPlan(options, assets).blueprintName,
						},
					};
				}),
				revise: mock(async (input: { definition: unknown }) => {
					calls.push("reviseBlueprint");
					currentDefinition = input.definition;
					return {};
				}),
				publish: mock(async () => {
					calls.push("publishBlueprint");
					return { revision: { id: REVISION } };
				}),
				get: mock(async () => ({
					blueprint: { organizationId: ORG, status: "published" },
					currentRevision: { id: REVISION, definition: currentDefinition },
				})),
			},
		},
	};
	return {
		options,
		entry,
		worker,
		provider,
		api,
		calls,
		client: api as unknown as InstallerClient,
	};
}
describe("calendar coordinator asset installation", () => {
	it("rejects wrong organization, retired worker or insufficient personal provider scopes before writes", async () => {
		for (const mode of [
			"org",
			"retired",
			"scope",
			"provider-disabled",
		] as const) {
			const h = harness();
			if (mode === "org") h.worker.organizationId = "other";
			if (mode === "retired") h.worker.status = "retired";
			if (mode === "scope")
				h.provider.availableScopes = [
					"https://www.googleapis.com/auth/calendar.readonly",
				];
			if (mode === "provider-disabled") h.provider.enabled = false;
			await expect(
				installAssets(h.options, assets, h.client),
			).rejects.toThrow();
			expect(h.calls).toEqual([]);
		}
	});
});
