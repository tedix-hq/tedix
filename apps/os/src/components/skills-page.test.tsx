import type {
	SkillEntry,
	SkillSchedule,
} from "@tedix/api-contract/contracts/cognitive";
import type {
	WorkflowDefinition,
	WorkflowDefinitionHealth,
} from "@tedix/api-contract/contracts/workflows";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { CardRunLinkProps } from "./chat-cards";

const skillsApi = vi.hoisted(() => ({
	listByOrg: vi.fn(),
	listWorkflowSchedules: vi.fn(),
	runWorkflow: vi.fn(),
	get: vi.fn(),
	validate: vi.fn(),
	record: vi.fn(),
	restore: vi.fn(),
	listPromotionCandidates: vi.fn(),
	promote: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn());
const workflowsApi = vi.hoisted(() => ({
	listDefinitions: vi.fn(),
	listDefinitionHealth: vi.fn(),
}));
const tedisApi = vi.hoisted(() => ({ list: vi.fn() }));
const approvalsApi = vi.hoisted(() => ({ list: vi.fn() }));
const permissions = vi.hoisted(() => ({ canManage: true, role: "owner" }));

vi.mock("@/lib/api", () => ({
	osApi: {
		skills: skillsApi,
		workflows: workflowsApi,
		tedis: tedisApi,
		tediApprovals: approvalsApi,
	},
}));
vi.mock("@/lib/tedi-permissions", () => ({
	useCanManageTedis: () => permissions.canManage,
}));
vi.mock("@/lib/use-os-preferences", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/use-os-preferences")>()),
	useOsOperationalContext: () => ({
		data: { authority: { role: permissions.role } },
	}),
}));

// Catalog rows are real router links in the product. This component suite
// renders them without the application RouterProvider, so retain the anchor
// contract while isolating these tests from router context.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigate,
	Link: ({
		to,
		params,
		children,
		className,
		title,
	}: {
		to: string;
		params?: Record<string, string>;
		children?: React.ReactNode;
		className?: string;
		title?: string;
	}) => (
		<a
			className={className}
			title={title}
			href={params?.skillId ? `/skills/${params.skillId}` : to}
		>
			{children}
		</a>
	),
}));

import {
	buildSkillCatalogTree,
	driftTone,
	evidenceLabel,
	executableSkillIds,
	healthTone,
	lifecycleTone,
	scheduleSummary,
	SkillCatalogTree,
	skillOwnerLabel,
	SkillRow,
	SkillsEmpty,
	SkillsPage,
	WorkflowRow,
	skillDetailLabel,
	workflowMetaLabel,
	WorkflowsEmpty,
} from "./skills-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SKILL_ID = "22222222-2222-4222-8222-222222222222";
const TEDI_ID = "33333333-3333-4333-8333-333333333333";
const RUN_ID = "44444444-4444-4444-8444-444444444444";

const baseSkill: SkillEntry = {
	id: SKILL_ID,
	organizationId: "org-1",
	tediId: null,
	title: "Weekly digest",
	slug: "weekly-digest",
	description: "Compile and send the weekly customer digest",
	content: "# Weekly digest…",
	successCount: 8,
	failureCount: 1,
	lastUsedAt: "2026-08-10T09:00:00.000Z",
	revision: 3,
	visibility: "org",
	lifecycleState: "proven",
	paceLayer: "differentiation",
	summary: "Sends the weekly digest",
};

const operatorSurfaceStatic = {
	namespace: "workflows",
	runTool: null,
	statusTool: "workflows_get_status",
	historyTool: "workflows_list_runs",
	revisionsTool: null,
	mutationMode: "deploy_main",
	mutationTool: null,
} as const;

const staticDefinition: WorkflowDefinition = {
	kind: "static_platform",
	id: "platform:memory_reflection",
	title: "Memory reflection",
	description: "Nightly memory consolidation",
	engine: "cloudflare_workflows",
	binding: "MEMORY_REFLECTION",
	entrypoint: "MemoryReflectionWorkflow",
	triggers: ["cron"],
	operatorSurface: operatorSurfaceStatic,
	scope: "platform",
	ownerKind: "platform",
	sourceKind: "deployed_entrypoint",
	workflowType: "memory_reflection",
	lifecycleState: "active",
};

const dynamicDefinition: WorkflowDefinition = {
	kind: "dynamic_skill",
	id: `skill:${SKILL_ID}`,
	title: "Weekly digest",
	description: "Runs the weekly digest workflow",
	engine: "cloudflare_workflows",
	binding: "SKILL_WORKFLOW",
	entrypoint: "SkillWorkflow",
	triggers: ["schedule"],
	operatorSurface: {
		namespace: "skills",
		runTool: "run_skill_workflow",
		statusTool: "run_skill_workflow_status",
		historyTool: "run_skill_workflow_history",
		revisionsTool: "list_skill_revisions",
		mutationMode: "governed_skill_revision",
		mutationTool: "improve_skills",
	},
	scope: "organization",
	ownerKind: "tenant",
	sourceKind: "revisioned_skill_source",
	skillId: SKILL_ID,
	skillSlug: "weekly-digest",
	skillRevision: 3,
	tediId: TEDI_ID,
	lifecycleState: "proven",
	updatedAt: "2026-08-12T09:00:00.000Z",
};

const dynamicHealth: WorkflowDefinitionHealth = {
	definitionId: dynamicDefinition.id,
	title: "Weekly digest",
	kind: "dynamic_skill",
	lifecycleState: "proven",
	currentRevision: 3,
	healthStatus: "healthy",
	driftStatus: "in_sync",
	executionSurface: {
		kind: "skill_runtime_service",
		binding: "SKILL_WORKFLOW",
		available: true,
		checkedAt: "2026-08-13T00:00:00.000Z",
	},
	latestRun: {
		id: RUN_ID,
		status: "completed",
		startedAt: "2026-08-12T09:00:00.000Z",
		completedAt: "2026-08-12T09:05:00.000Z",
		observedRevision: 3,
		lastReconciledAt: null,
		source: "skill_runs_snapshot",
	},
	notes: [],
};

const baseSchedule: SkillSchedule = {
	id: "55555555-5555-4555-8555-555555555555",
	organizationId: "org-1",
	skillId: SKILL_ID,
	tediId: TEDI_ID,
	cron: "0 9 * * 1",
	params: {},
	enabled: true,
	nextFireAt: "2026-08-17T09:00:00.000Z",
};

const StubRunLink = ({ params, children }: CardRunLinkProps) => (
	<a href={`/work/runs/${params.runId}`}>{children}</a>
);

describe("lifecycleTone", () => {
	it("maps every lifecycle state to an honest tone", () => {
		expect(lifecycleTone("draft")).toBe("neutral");
		expect(lifecycleTone("active")).toBe("active");
		expect(lifecycleTone("proven")).toBe("done");
		expect(lifecycleTone("crystallized")).toBe("done");
		expect(lifecycleTone("stale")).toBe("warn");
		expect(lifecycleTone("archived")).toBe("blocked");
		expect(lifecycleTone(null)).toBe("neutral");
		expect(lifecycleTone(undefined)).toBe("neutral");
	});
});

describe("executableSkillIds", () => {
	it("collects only dynamic_skill definition skillIds", () => {
		const ids = executableSkillIds([staticDefinition, dynamicDefinition]);
		expect(ids.has(SKILL_ID)).toBe(true);
		expect(ids.size).toBe(1);
	});
});

describe("workflow tones", () => {
	it("maps health statuses without alarming on dormant/unknown", () => {
		expect(healthTone("healthy")).toBe("done");
		expect(healthTone("active")).toBe("active");
		expect(healthTone("attention")).toBe("warn");
		expect(healthTone("degraded")).toBe("blocked");
		expect(healthTone("dormant")).toBe("neutral");
		expect(healthTone("unknown")).toBe("neutral");
	});

	it("keeps unobserved drift neutral — missing history is not failure", () => {
		expect(driftTone("in_sync")).toBe("done");
		expect(driftTone("unobserved")).toBe("neutral");
		expect(driftTone("not_applicable")).toBe("neutral");
		expect(driftTone("revision_mismatch")).toBe("warn");
		expect(driftTone("unexecuted_revision")).toBe("warn");
		expect(driftTone("unknown_revision")).toBe("warn");
		expect(driftTone("missing_execution_surface")).toBe("blocked");
	});
});

describe("labels", () => {
	it("counts usage evidence with honest empty and singular forms", () => {
		expect(evidenceLabel(baseSkill)).toBe("8 successes · 1 failure");
		expect(evidenceLabel({ successCount: 1, failureCount: 0 })).toBe(
			"1 success",
		);
		expect(evidenceLabel({ successCount: 0, failureCount: 0 })).toBe(
			"no recorded uses",
		);
	});

	it("names the owner or falls back to Shared with everyone", () => {
		expect(skillOwnerLabel({ tediId: null })).toBe("Shared with everyone");
		expect(skillOwnerLabel({ tediId: TEDI_ID })).toBe("a tedi");
		expect(skillOwnerLabel({ tediId: TEDI_ID }, { [TEDI_ID]: "Sana" })).toBe(
			"Sana",
		);
	});

	it("describes static definitions by workflow type and binding", () => {
		expect(workflowMetaLabel(staticDefinition)).toBe(
			"memory reflection · MEMORY_REFLECTION",
		);
	});

	it("describes dynamic definitions by skill slug, revision, and owner", () => {
		expect(workflowMetaLabel(dynamicDefinition, { [TEDI_ID]: "Sana" })).toBe(
			"weekly-digest · rev 3 · Sana",
		);
	});
});

describe("scheduleSummary", () => {
	it("is null with no schedules", () => {
		expect(scheduleSummary([])).toBeNull();
	});

	it("shows the cadence, not the stored expression, for one enabled schedule", () => {
		const summary = scheduleSummary([baseSchedule], {
			timeZone: "UTC",
			locale: "en-US",
		});
		expect(summary).toEqual({
			tone: "active",
			label: "scheduled · Every Monday at 9:00 AM",
		});
		expect(summary?.label).not.toContain(baseSchedule.cron);
	});

	it("warns when an enabled schedule is failing or budget-blocked", () => {
		expect(
			scheduleSummary([{ ...baseSchedule, lastError: "boom" }])?.tone,
		).toBe("warn");
		expect(
			scheduleSummary([
				{ ...baseSchedule, lastBudgetBlockedAt: "2026-08-12T00:00:00.000Z" },
			])?.tone,
		).toBe("warn");
	});

	it("marks all-disabled schedules as off, not failing", () => {
		expect(scheduleSummary([{ ...baseSchedule, enabled: false }])).toEqual({
			tone: "neutral",
			label: "schedule off",
		});
	});

	it("counts multiple enabled schedules", () => {
		expect(
			scheduleSummary([
				baseSchedule,
				{ ...baseSchedule, id: "other", cron: "0 18 * * 5" },
			])?.label,
		).toBe("2 schedules");
	});
});

describe("SkillRow", () => {
	it("renders lifecycle, executable chip, title, provenance, and evidence", () => {
		const html = renderToStaticMarkup(
			<SkillRow skill={baseSkill} executable={true} />,
		);
		expect(html).toContain("Proven");
		expect(html).toContain("Runs a script");
		expect(html).toContain("Weekly digest");
		expect(html).not.toContain(">weekly-digest · rev 3");
		expect(html).toContain(
			'title="weekly-digest · rev 3 · differentiation layer"',
		);
		expect(html).toContain("Shared with everyone · 8 successes · 1 failure");
		expect(html).toContain("Sends the weekly digest");
		expect(html).toContain('dateTime="2026-08-10T09:00:00.000Z"');
		expect(html).toContain(`href="/skills/${SKILL_ID}"`);
		expect(html.indexOf("Weekly digest")).toBeLessThan(html.indexOf("Proven"));
		expect(html).toContain("Runs a script · Shared with everyone");
		expect(html.match(/href=/g)).toHaveLength(1);
	});

	it("shows one responsive summary and keeps internal identity in the tooltip", () => {
		const html = renderToStaticMarkup(
			<SkillRow skill={baseSkill} executable={true} />,
		);
		expect(html.match(/data-row-summary/g)).toHaveLength(1);
		expect(html).not.toContain("max-sm:truncate");
		expect(html).toContain("max-sm:wrap-anywhere");
		expect(html).toContain("Shared with everyone · 8 successes · 1 failure");
		expect(skillDetailLabel(baseSkill)).toBe(
			"weekly-digest · rev 3 · differentiation layer",
		);
	});

	it("marks instruction-only skills as Instructions", () => {
		const html = renderToStaticMarkup(
			<SkillRow skill={baseSkill} executable={false} />,
		);
		expect(html).toContain("Instructions");
		expect(html).not.toContain("Runs a script");
	});

	it("renders no execution chip while the workflow catalog is unresolved", () => {
		const html = renderToStaticMarkup(<SkillRow skill={baseSkill} />);
		expect(html).not.toContain("Instructions");
		expect(html).not.toContain("Runs a script");
	});

	it("names the owning tedi and omits absent nullable fields", () => {
		const html = renderToStaticMarkup(
			<SkillRow
				skill={{
					...baseSkill,
					tediId: TEDI_ID,
					lifecycleState: null,
					summary: null,
					description: null,
					lastUsedAt: null,
				}}
				tediNames={{ [TEDI_ID]: "Sana" }}
			/>,
		);
		expect(html).toContain("Sana");
		expect(html).not.toContain("Proven");
		expect(html).toContain('differentiation layer"');
		expect(html).not.toContain("last used");
	});
});

describe("WorkflowRow", () => {
	it("renders kind, health, drift, schedule chips and the Activity run link", () => {
		const html = renderToStaticMarkup(
			<WorkflowRow
				definition={dynamicDefinition}
				health={dynamicHealth}
				schedules={[baseSchedule]}
				tediNames={{ [TEDI_ID]: "Sana" }}
				LinkComponent={StubRunLink}
			/>,
		);
		expect(html).toContain(">Skill<");
		expect(html).toContain("Healthy");
		expect(html).toContain("In sync");
		expect(html).toContain("Scheduled · Every Monday at");
		expect(html).not.toContain(baseSchedule.cron);
		expect(html).toContain('title="weekly-digest · rev 3 · Sana"');
		expect(html).toContain(">Sana · 1 trigger");
		expect(html).toContain("last run completed");
		expect(html).toContain(`href="/work/runs/${RUN_ID}"`);
		expect(html).toContain("Run details");
		expect(html.indexOf("Weekly digest")).toBeLessThan(html.indexOf(">Skill<"));
	});

	it("never links platform run evidence into the skill-run Activity surface", () => {
		const html = renderToStaticMarkup(
			<WorkflowRow
				definition={staticDefinition}
				health={{
					...dynamicHealth,
					definitionId: staticDefinition.id,
					kind: "static_platform",
					latestRun: {
						...dynamicHealth.latestRun!,
						source: "workflow_run_ledger",
					},
				}}
				LinkComponent={StubRunLink}
			/>,
		);
		expect(html).toContain(">Tedix platform job<");
		expect(html).toContain("last run completed");
		expect(html).not.toContain("href=");
	});

	it("renders without health chips while the health read is unresolved", () => {
		const html = renderToStaticMarkup(
			<WorkflowRow definition={staticDefinition} LinkComponent={StubRunLink} />,
		);
		expect(html).toContain("Memory reflection");
		expect(html).not.toContain("Healthy");
		expect(html).not.toContain("last run");
	});
});

describe("empty states", () => {
	it("explains the empty skill catalog without implying failure", () => {
		expect(renderToStaticMarkup(<SkillsEmpty />)).toContain("No skills yet");
	});

	it("explains the empty workflow catalog and where runs land", () => {
		const html = renderToStaticMarkup(<WorkflowsEmpty />);
		expect(html).toContain("No automations yet");
		expect(html).toContain("Activity");
	});
});

// ---------------------------------------------------------------------------
// Page composition (mocked osApi)
// ---------------------------------------------------------------------------

const cleanups: Array<() => void> = [];

function renderSkillsPage(
	props: React.ComponentProps<typeof SkillsPage> = {},
): HTMLElement {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<SkillsPage {...props} />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

describe("skill catalog hierarchy", () => {
	it("projects catalog folders without changing skill identity", () => {
		const nested = {
			...baseSkill,
			id: "nested-skill",
			title: "Monthly digest",
			slug: "monthly-digest",
			folderPath: "operations/reports",
		};
		const tree = buildSkillCatalogTree([nested, baseSkill]);
		expect(tree.skills.map((skill) => skill.slug)).toEqual(["weekly-digest"]);
		expect(tree.children[0]).toMatchObject({
			name: "operations",
			path: "operations",
		});
		expect(tree.children[0]?.children[0]?.skills[0]).toMatchObject({
			slug: "monthly-digest",
			folderPath: "operations/reports",
		});
	});

	it("renders nested folder labels and skills with Kumo catalog rows", () => {
		const markup = renderToStaticMarkup(
			<SkillCatalogTree
				entries={[{ ...baseSkill, folderPath: "operations/reports" }]}
				executableIds={new Set([baseSkill.id])}
				executableResolved
				tediNames={{}}
			/>,
		);
		expect(markup).toContain('data-folder-path="operations"');
		expect(markup).toContain('data-folder-path="operations/reports"');
		expect(markup).toContain("Weekly digest");
		expect(markup).toContain("Runs a script");
		expect(markup).toContain('aria-expanded="true"');
		expect(markup).toContain("1 skill");
		expect(markup).not.toContain(">operations/reports<");
		expect(markup).not.toContain("ml-6");
	});

	it("keeps each folder's closed state when search temporarily removes it", () => {
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		cleanups.push(() => {
			act(() => root.unmount());
			node.remove();
		});
		const entries = [
			baseSkill,
			{
				...baseSkill,
				id: "grouped",
				folderPath: "reports",
				title: "Monthly report",
			},
		];
		const render = (rows: SkillEntry[]) =>
			act(() =>
				root.render(
					<SkillCatalogTree
						entries={rows}
						executableIds={new Set()}
						executableResolved
						tediNames={{}}
					/>,
				),
			);
		render(entries);
		const toggle = () => node.querySelector<HTMLButtonElement>("button")!;
		expect(toggle().textContent).toBe("reports1 skill");
		expect(toggle().getAttribute("aria-expanded")).toBe("true");
		act(() => toggle().click());
		expect(toggle().getAttribute("aria-expanded")).toBe("false");
		render([baseSkill]);
		expect(node.querySelector("button")).toBeNull();
		render(entries);
		expect(toggle().getAttribute("aria-expanded")).toBe("false");
		act(() => toggle().click());
		expect(toggle().getAttribute("aria-expanded")).toBe("true");
		expect(node.textContent).toContain("Monthly report");
	});
});

/** One macrotask tick is occasionally not enough for a query to settle. */
async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

beforeEach(() => {
	permissions.canManage = true;
	permissions.role = "owner";
	for (const mock of [
		...Object.values(skillsApi),
		...Object.values(workflowsApi),
		...Object.values(tedisApi),
		...Object.values(approvalsApi),
	]) {
		mock.mockReset();
	}
	skillsApi.listByOrg.mockResolvedValue({ entries: [], total: 0 });
	skillsApi.listWorkflowSchedules.mockResolvedValue({
		schedules: [],
		total: 0,
		offset: 0,
		limit: 20,
		nextOffset: null,
	});
	workflowsApi.listDefinitions.mockResolvedValue({
		definitions: [],
		counts: { total: 0 },
		truncated: false,
	});
	workflowsApi.listDefinitionHealth.mockResolvedValue({ health: [] });
	tedisApi.list.mockResolvedValue({ data: [] });
	approvalsApi.list.mockResolvedValue({ data: [] });
	skillsApi.listPromotionCandidates.mockResolvedValue({ entries: [] });
});

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

describe("SkillsPage", () => {
	describe("Ready to share", () => {
		const candidate = {
			...baseSkill,
			tediId: TEDI_ID,
			lifecycleState: "proven",
			successCount: 4,
		};
		const clickButton = async (container: HTMLElement, label: string) => {
			const button = [...document.body.querySelectorAll("button")].find(
				(node) =>
					node.textContent === label ||
					node.getAttribute("aria-label") === label,
			);
			expect(button, label).toBeDefined();
			await act(async () => button!.click());
			await flush();
		};

		it("previews with a dry run and promotes only after confirmation", async () => {
			permissions.role = "admin";
			tedisApi.list.mockResolvedValue({
				data: [{ id: TEDI_ID, name: "sana", displayName: "Sana" }],
			});
			skillsApi.listPromotionCandidates.mockResolvedValue({
				entries: [candidate],
			});
			skillsApi.promote.mockImplementation(async (input) => ({
				id: SKILL_ID,
				applied: input.dryRun === false,
				changes: [
					{
						code: "PROMOTE_TO_BASELINE",
						field: "tediId",
						before: TEDI_ID,
						after: null,
					},
				],
				entry: null,
			}));
			const container = renderSkillsPage();
			await flush();
			expect(container.textContent).toContain("Ready to share");
			expect(container.textContent).toContain("Used by Sana · 4 successes");

			await clickButton(container, "Preview sharing Weekly digest");
			expect(skillsApi.promote).toHaveBeenCalledTimes(1);
			expect(skillsApi.promote.mock.calls[0]![0]).toEqual({
				id: SKILL_ID,
				dryRun: true,
			});
			expect(document.body.textContent).toContain(
				"Moves the skill from Sana to the organization library.",
			);

			await clickButton(container, "Promote to library");
			expect(skillsApi.promote).toHaveBeenCalledTimes(2);
			expect(skillsApi.promote.mock.calls[1]![0]).toEqual({
				id: SKILL_ID,
				dryRun: false,
			});
			expect(document.body.textContent).toContain(
				"Promoted. The skill is now in the organization library.",
			);
		});

		it("cannot confirm while the preview reports a blocker", async () => {
			permissions.role = "owner";
			skillsApi.listPromotionCandidates.mockResolvedValue({
				entries: [candidate],
			});
			skillsApi.promote.mockResolvedValue({
				id: SKILL_ID,
				applied: false,
				changes: [
					{
						code: "BASELINE_SLUG_EXISTS",
						field: "slug",
						note: 'baseline skill b-1 already uses slug "weekly-digest"',
					},
				],
				entry: null,
			});
			const container = renderSkillsPage();
			await flush();
			await clickButton(container, "Preview sharing Weekly digest");
			expect(document.body.textContent).toContain(
				'Blocked: baseline skill b-1 already uses slug "weekly-digest"',
			);
			const confirm = [...document.body.querySelectorAll("button")].find(
				(node) => node.textContent === "Promote to library",
			);
			expect(confirm?.hasAttribute("disabled")).toBe(true);
		});

		it("shows nothing to members and does not ask for candidates", async () => {
			permissions.role = "member";
			skillsApi.listPromotionCandidates.mockResolvedValue({
				entries: [candidate],
			});
			const container = renderSkillsPage();
			await flush();
			expect(container.textContent).not.toContain("Ready to share");
			expect(skillsApi.listPromotionCandidates).not.toHaveBeenCalled();
		});
	});
	it("shows owners a pending request to keep a flow draft and links to its approval", async () => {
		approvalsApi.list.mockResolvedValue({
			data: [
				{
					id: "approval-keep-1",
					actionType: "skill_draft_promotion",
					description:
						'Keep the flow draft "Inbox sweep" as a skill: it completed 3 runs.',
					payload: { skillId: SKILL_ID, completedRuns: 3 },
					status: "pending",
					createdAt: "2026-12-10T08:00:00.000Z",
				},
			],
		});
		const container = renderSkillsPage();
		await flush();
		expect(approvalsApi.list).toHaveBeenCalledWith(
			expect.objectContaining({
				status: "pending",
				actionType: "skill_draft_promotion",
			}),
			expect.anything(),
		);
		expect(container.textContent).toContain("Waiting for your review");
		expect(container.textContent).toContain("Inbox sweep");
		expect(
			container.querySelector(
				'a[href="/work?tab=needs-you&type=approvals&approval=approval-keep-1"]',
			),
		).not.toBeNull();
	});

	it("requests non-archived skills by default and resets pagination on the URL toggle", async () => {
		skillsApi.listByOrg.mockImplementation(async (input) =>
			input.lifecycleState === "archived"
				? { entries: [], total: 44 }
				: { entries: [baseSkill], total: 4 },
		);
		const onSearchChange = vi.fn();
		const container = renderSkillsPage({ onSearchChange });
		await flush();
		expect(skillsApi.listByOrg).toHaveBeenCalledWith(
			{
				limit: 20,
				offset: 0,
				summary: true,
				excludeArchived: true,
				excludeImprovements: true,
				catalogView: "reusable",
			},
			expect.anything(),
		);
		expect(container.querySelector('[aria-label="4 results"]')).not.toBeNull();
		const toggle = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Show archived (44)",
		)!;
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		await act(async () => toggle.click());
		expect(onSearchChange).toHaveBeenCalledWith({
			showArchived: true,
			page: 1,
		});
	});

	it("includes archived search matches and their count when enabled", async () => {
		const archived = {
			...baseSkill,
			title: "Digest improvement",
			lifecycleState: "archived",
		};
		skillsApi.listByOrg.mockImplementation(async (input) => ({
			entries: input.lifecycleState ? [] : [archived],
			total: 1,
		}));
		const onSearchChange = vi.fn();
		const container = renderSkillsPage({
			search: {
				section: "skills",
				q: "improvement",
				page: 2,
				showArchived: true,
				catalogView: "reusable",
			},
			onSearchChange,
		});
		await flush();
		expect(skillsApi.listByOrg).toHaveBeenCalledWith(
			{
				limit: 20,
				offset: 20,
				summary: true,
				excludeArchived: false,
				excludeImprovements: true,
				catalogView: "reusable",
				query: "improvement",
			},
			expect.anything(),
		);
		expect(container.textContent).toContain("Digest improvement");
		expect(container.querySelector('[aria-label="1 results"]')).not.toBeNull();
		const toggle = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Hide archived (1)",
		)!;
		await act(async () => toggle.click());
		expect(onSearchChange).toHaveBeenCalledWith({
			showArchived: false,
			page: 1,
		});
	});

	describe("restoring an archived skill", () => {
		const archived = { ...baseSkill, lifecycleState: "archived" as const };
		const showArchived = {
			section: "skills" as const,
			q: "",
			page: 1,
			showArchived: true,
			catalogView: "reusable" as const,
		};
		const restoreButton = (container: HTMLElement) =>
			container.querySelector<HTMLButtonElement>(
				'button[aria-label="Restore Weekly digest"]',
			);

		it("restores an archived row and reloads the list", async () => {
			skillsApi.listByOrg.mockResolvedValue({
				entries: [archived, { ...baseSkill, id: "active-1", title: "Live" }],
				total: 2,
			});
			skillsApi.restore.mockResolvedValue({ entry: baseSkill });
			const container = renderSkillsPage({ search: showArchived });
			await flush();
			expect(
				container.querySelectorAll('button[aria-label^="Restore "]'),
			).toHaveLength(1);
			const listCalls = skillsApi.listByOrg.mock.calls.length;
			await act(async () => restoreButton(container)!.click());
			await flush();
			expect(skillsApi.restore).toHaveBeenCalledWith({ id: SKILL_ID });
			expect(skillsApi.listByOrg.mock.calls.length).toBeGreaterThan(listCalls);
		});

		it("shows the server message when the archive cannot be restored", async () => {
			skillsApi.listByOrg.mockResolvedValue({ entries: [archived], total: 1 });
			skillsApi.restore.mockRejectedValue(
				new Error(
					"Archive has no complete unchanged saved state; review this skill through improve_skills",
				),
			);
			const container = renderSkillsPage({ search: showArchived });
			await flush();
			await act(async () => restoreButton(container)!.click());
			await flush();
			expect(container.textContent).toContain(
				"Couldn't restore Weekly digest: Archive has no complete unchanged saved state",
			);
		});

		it("offers no restore to members", async () => {
			permissions.role = "member";
			skillsApi.listByOrg.mockResolvedValue({ entries: [archived], total: 1 });
			const container = renderSkillsPage({ search: showArchived });
			await flush();
			expect(restoreButton(container)).toBeNull();
		});
	});

	it("groups server result count and search in a Kumo toolbar", async () => {
		skillsApi.listByOrg.mockResolvedValue({ entries: [baseSkill], total: 21 });
		const onSearchChange = vi.fn();
		const container = renderSkillsPage({ onSearchChange });
		await flush();
		const input = container.querySelector<HTMLInputElement>(
			'input[aria-label="Search skills"]',
		);
		expect(input?.closest('[data-slot="page-toolbar"]')).not.toBeNull();
		expect(
			container.querySelector('[aria-label="21 results"]')?.textContent,
		).toBe("21 results");
		expect(
			container.querySelector(
				'[data-slot="section-header"] [data-slot="badge"]',
			),
		).toBeNull();
		await act(async () => {
			const setValue = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!;
			setValue.call(input, "digest");
			input!.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(onSearchChange).toHaveBeenCalledWith({ q: "digest", page: 1 });
	});

	it("shows bundle import only to managers on the skills section", async () => {
		const container = renderSkillsPage();
		await flush();
		expect(container.textContent).toContain("Import bundle");
		permissions.canManage = false;
		const readOnly = renderSkillsPage();
		await flush();
		expect(readOnly.textContent).not.toContain("Import bundle");
	});
	it("mounts Triggers as a URL-backed section without loading inactive panels", async () => {
		skillsApi.listByOrg.mockResolvedValue({ entries: [baseSkill], total: 1 });
		skillsApi.listWorkflowSchedules.mockResolvedValue({
			schedules: [baseSchedule],
			total: 1,
			offset: 0,
			limit: 20,
			nextOffset: null,
		});
		workflowsApi.listDefinitions.mockResolvedValue({
			definitions: [dynamicDefinition],
			counts: { total: 1 },
			truncated: false,
		});
		// latestRun stays null here: the run evidence chip renders a router Link,
		// and this harness mounts no RouterProvider — the linked path is covered
		// by the pure WorkflowRow tests above.
		workflowsApi.listDefinitionHealth.mockResolvedValue({
			health: [{ ...dynamicHealth, latestRun: null }],
		});
		const container = renderSkillsPage({
			search: {
				section: "triggers",
				q: "digest",
				page: 1,
				showArchived: false,
				catalogView: "reusable",
			},
		});
		await flush();
		expect(skillsApi.listByOrg).not.toHaveBeenCalled();
		expect(skillsApi.listWorkflowSchedules).toHaveBeenCalledWith(
			{ limit: 20, offset: 0, query: "digest" },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(container.textContent).toContain("Triggers");
		expect(container.textContent).toContain("Run now");
		expect(container.textContent).toContain("weekly on Monday at 9 AM");
	});

	it("shows the honest trigger empty state when no schedules exist", async () => {
		const container = renderSkillsPage({
			search: {
				section: "triggers",
				q: "",
				page: 1,
				showArchived: false,
				catalogView: "reusable",
			},
		});
		await flush();
		expect(container.textContent).toContain("No ambient triggers yet");
	});

	it("keeps workflow schedule enrichment independent from the definition page", async () => {
		skillsApi.listWorkflowSchedules.mockResolvedValue({
			schedules: [baseSchedule],
			total: 1,
			offset: 0,
			limit: 200,
			nextOffset: null,
		});
		workflowsApi.listDefinitions.mockResolvedValue({
			definitions: [dynamicDefinition],
			counts: { total: 21 },
			truncated: false,
		});
		workflowsApi.listDefinitionHealth.mockResolvedValue({
			health: [{ ...dynamicHealth, latestRun: null }],
		});

		const container = renderSkillsPage({
			search: {
				section: "workflows",
				q: "",
				page: 2,
				showArchived: false,
				catalogView: "reusable",
			},
		});
		await flush();

		expect(workflowsApi.listDefinitions).toHaveBeenCalledWith(
			{ limit: 20, offset: 20, excludeImprovements: true },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(skillsApi.listWorkflowSchedules).toHaveBeenCalledWith(
			{ limit: 200, offset: 0 },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(container.textContent).toContain("Scheduled · Every Monday at");
		expect(container.textContent).not.toContain(baseSchedule.cron);
	});
});

describe("Duplicate skill", () => {
	const source: SkillEntry = {
		...baseSkill,
		tediId: TEDI_ID,
		content:
			"---\nname: weekly-digest\ndescription: Compile the digest\n---\n# Weekly digest\n\n1. Gather\n2. Send",
		files: {
			"scripts/workflow.ts": "export default {}",
			"references/tone.md": "# Tone",
		},
		inputSchema: {
			type: "object",
			properties: { week: { type: "string" } },
		},
		folderPath: "operations",
	};

	async function openDuplicate() {
		skillsApi.listByOrg.mockResolvedValue({ entries: [baseSkill], total: 1 });
		skillsApi.get.mockResolvedValue({ entry: source, usedBy: [] });
		const container = renderSkillsPage();
		await flush();
		const action = container.querySelector(
			'button[aria-label="Duplicate Weekly digest"]',
		) as HTMLButtonElement;
		await act(async () => action.click());
		await flush();
		return document.querySelector("#skill-duplicate-name") as HTMLInputElement;
	}

	async function typeName(input: HTMLInputElement, value: string) {
		const setValue = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!;
		await act(async () => {
			setValue.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	const duplicateButton = () =>
		[...document.querySelectorAll("button")].find(
			(button) => button.textContent === "Duplicate",
		) as HTMLButtonElement;

	it("records a draft copy with the source's full instructions, files and inputs, then opens it", async () => {
		skillsApi.validate.mockResolvedValue({
			valid: true,
			errors: [],
			warnings: [],
		});
		skillsApi.record.mockResolvedValue({ entry: { id: "copy-1" } });
		const input = await openDuplicate();
		expect(input.value).toBe("Weekly digest copy");
		await act(async () => duplicateButton().click());
		await flush();
		const copied = {
			title: "Weekly digest copy",
			content: source.content,
			files: source.files,
			inputSchema: source.inputSchema,
			tediId: TEDI_ID,
		};
		expect(skillsApi.validate).toHaveBeenCalledWith(
			expect.objectContaining(copied),
		);
		expect(skillsApi.record).toHaveBeenCalledWith(
			expect.objectContaining({
				...copied,
				folderPath: "operations",
				sourceSkillId: SKILL_ID,
				sourceRevision: 3,
				lifecycleState: "draft",
				validate: "error",
			}),
		);
		expect(navigate).toHaveBeenCalledWith({
			to: "/skills/$skillId",
			params: { skillId: "copy-1" },
		});
	});

	it("refuses a taken name and shows validation errors without recording", async () => {
		const input = await openDuplicate();
		await typeName(input, " weekly DIGEST ");
		expect(document.body.textContent).toContain(
			"Another skill is already called Weekly digest",
		);
		expect(duplicateButton().disabled).toBe(true);

		skillsApi.validate.mockResolvedValue({
			valid: false,
			errors: [{ code: "EMPTY_BODY", message: "Instructions are empty" }],
			warnings: [],
		});
		await typeName(input, "Weekly digest v2");
		await act(async () => duplicateButton().click());
		await flush();
		expect(document.body.textContent).toContain("Instructions are empty");
		expect(skillsApi.record).not.toHaveBeenCalled();
	});
});
