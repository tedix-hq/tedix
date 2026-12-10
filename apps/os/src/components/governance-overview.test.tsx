import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { GovernanceOverview as GovernanceOverviewData } from "@tedix/api-contract/contracts/governance";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ governance: { overview: vi.fn() } }));
vi.mock("@/lib/api", () => ({ osApi: api }));
import { GovernanceOverview } from "./governance-overview";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
});

const overview: GovernanceOverviewData = {
	organizationId: "org-1",
	generatedAt: "2026-12-10T09:00:00.000Z",
	doctrine: "Every enforced cell names its gate.",
	decisionRights: [
		{
			domain: "architecture",
			title: "Architecture",
			question: "Who shapes how tedis work?",
			controls: [
				{
					surface: "skill revisions",
					decide: ["owner", "admin"],
					propose: ["tedi"],
					enforcedBy: "assertSkillWrite (apps/api/src/skills.ts)",
					status: "enforced",
					notes: null,
				},
				{
					surface: "restricted",
					decide: [],
					propose: [],
					enforcedBy: null,
					status: "ungoverned",
					notes: "restricted",
				},
			],
		},
	],
	tedis: [
		{
			tediId: "tedi-1",
			slug: "scout",
			name: "Scout",
			objectives: {
				activeTotal: 2,
				byGateType: {},
				byAutonomyLevel: {},
				gates: [],
				gatesTruncated: false,
			},
			skillPortfolio: {
				totalSkills: 0,
				innovation: 0,
				differentiation: 0,
				record: 0,
			},
			pendingApprovals: 7,
			reviewFlaggedSkills: 1,
			cronExecutions24h: { fires: 4, failures: 1, lastFireAt: null },
		},
	],
	tediTotal: 1,
	tedisTruncated: false,
	orgSkillPortfolio: {
		totalSkills: 0,
		layers: {},
		healthyEnvelope: {},
		stagnation: false,
		stagnationKind: null,
	},
	orgScopedReviewFlaggedSkills: 0,
	pendingApprovalsTotal: 7,
	recentEvents: [
		{
			at: "2026-12-09T08:00:00.000Z",
			kind: "tedi.config_change",
			actorType: "user",
			actorId: "user-1",
			resourceType: "tedi",
			resourceId: "tedi-1",
			summary: "Scout's schedule was changed",
		},
	],
	eventCoverage: {
		auditedActions: [],
		derived: [],
		notRecorded: ["skill pace-layer moves"],
	},
};

describe("governance overview", () => {
	it("shows decision rights, tedi state, events and redacted gaps as sent", async () => {
		api.governance.overview.mockResolvedValue(overview);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		const cache = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		await act(async () => {
			root.render(
				<QueryClientProvider client={cache}>
					<GovernanceOverview />
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});

		const rows = [...container.querySelectorAll("tbody tr")];
		expect(rows[0]?.textContent).toContain("Architecture");
		expect(rows[0]?.textContent).toContain("Enforced");
		expect(rows[0]?.textContent).toContain(
			"assertSkillWrite (apps/api/src/skills.ts)",
		);
		const gap = [...(rows[1]?.querySelectorAll("td") ?? [])].map(
			(td) => td.textContent,
		);
		expect(gap).toEqual(["restrictedrestricted", "—", "—", "Ungoverned", "—"]);

		const tedi = container.querySelector('[aria-label="Tedi governance"] li');
		expect(tedi?.textContent).toContain("Scout");
		expect(tedi?.textContent).toContain("7 pending approvals");
		expect(
			container.querySelector('[aria-label="Recent governance events"]')
				?.textContent,
		).toContain("Scout's schedule was changed");
		expect(container.textContent).toContain(
			"Not recorded in this feed: skill pace-layer moves.",
		);
	});
});
