import type {
	FactoryScoreboardEntry,
	Project,
	ProjectPortfolioEntry,
} from "@tedix/api-contract/contracts/projects";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	factoryScoreboardQueryOptions,
	goalEpicListQueryOptions,
	goalListQueryOptions,
	projectPortfolioQueryOptions,
	workNeedsYouInteractionsQueryOptions,
} from "@/lib/os-query-options";
import { Route as WorkIndexRoute } from "@/routes/_session/_tenant/work.index";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import {
	GoalsOverview,
	PortfolioApp,
	type ProjectListFilter,
	crossOrgPortfolioUrl,
	filterProjects,
	groupFactories,
	groupProjectsByStatus,
	isPlaceholderBrief,
	projectBriefLine,
	projectListEntries,
	usedSections,
} from "./work-portfolio-page";
import {
	isProjectOverdue,
	projectTargetDay,
	projectTargetLabel,
	projectTargetValue,
} from "@/lib/project-target-date";

const BUCKETS = ["Projects", "Active", "Leads", "Side", "Empty"].map(
	(label) => ({ key: label.toLowerCase(), label }),
);
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const TEDI_ID = "44444444-4444-4444-8444-444444444444";

function projectRow(
	n: number,
	name: string,
	metadata: Project["metadata"],
	overrides: Partial<Project> = {},
): Project {
	return {
		id: `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`,
		orgId: ORG_ID,
		key: `P-${n}`,
		name,
		description: null,
		status: "active",
		leadTediId: null,
		ownerUserId: "owner-1",
		objectiveId: null,
		targetDate: null,
		metadata,
		createdAt: "2026-09-01T00:00:00.000Z",
		updatedAt: "2026-09-02T00:00:00.000Z",
		archivedAt: null,
		archivedFromStatus: null,
		...overrides,
	};
}

const PROJECTS = [
	projectRow(1, "zeta", { portfolioBucket: "Side", portfolioTitle: "Zeta" }),
	projectRow(
		2,
		"Harbor tours",
		{ portfolioBucket: " projects " },
		{
			description: "\n## Run weekend harbor tours\nSecond line",
			leadTediId: TEDI_ID,
		},
	),
	projectRow(3, "Alpha", { portfolioBucket: "PROJECTS" }),
	projectRow(4, "Loose notes", null),
	projectRow(
		5,
		"Old shop",
		{ portfolioBucket: "Active" },
		{
			status: "archived",
			archivedAt: "2026-09-03T00:00:00.000Z",
			archivedFromStatus: "active",
		},
	),
	projectRow(
		6,
		"Placeholder",
		{ portfolioBucket: "Leads", portfolioOrg: "acme-demo" },
		{ description: "No records yet; owner to define" },
	),
];

function portfolioRow(
	project: Project,
	overrides: Partial<ProjectPortfolioEntry> = {},
): ProjectPortfolioEntry {
	return {
		project,
		leadTediName: null,
		total: 0,
		byDisposition: {},
		next: null,
		health: null,
		lastActivityAt: null,
		...overrides,
	};
}

const PORTFOLIO = PROJECTS.map((project) =>
	project.id === PROJECTS[1]!.id
		? portfolioRow(project, {
				leadTediName: "Nova",
				total: 3,
				byDisposition: { proposed: 2, accepted: 1 },
				next: { id: "item-accepted", title: "Book the boat" },
				health: "at_risk",
			})
		: portfolioRow(project),
);

function interaction(
	n: number,
	state: "open" | "resolved" = "open",
	projectId?: string,
) {
	return {
		request: {
			id: `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`,
			subject: `Question ${n}`,
			metadata: {},
			workItemId: null,
			projectId,
			requestedAt: `2026-09-10T00:00:${String(n).padStart(2, "0")}.000Z`,
		},
		effectiveState: state,
		canRespond: true,
		canCancel: false,
		workItem: null,
		responseCount: 0,
	};
}

function factory(
	overrides: Partial<FactoryScoreboardEntry> = {},
): FactoryScoreboardEntry {
	return {
		kind: "skill_loop",
		id: "skill-digest",
		name: "Daily digest",
		tediId: TEDI_ID,
		tediName: "Nova",
		cron: "0 7 * * *",
		runs: 7,
		succeeded: 6,
		lastRunAt: "2026-09-09 07:00:00",
		outputs: 2,
		workClosed: 1,
		lastResult: {
			kind: "output",
			id: "output-brief",
			title: "Weekly brief",
			at: "2026-09-09 07:05:00",
		},
		paused: false,
		idle: false,
		verdict: null,
		verdictReason: null,
		...overrides,
	};
}

const FACTORIES = [
	factory(),
	factory({
		kind: "blueprint",
		id: "bp-crm",
		name: "CRM factory",
		tediId: null,
		tediName: null,
		cron: null,
		outputs: 0,
		workClosed: 0,
		lastResult: null,
		idle: true,
	}),
];

function seededClient({
	portfolio = PORTFOLIO,
	interactions = [] as ReturnType<typeof interaction>[],
	factories = FACTORIES,
} = {}) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	queryClient.setQueryData(projectPortfolioQueryOptions().queryKey, {
		data: portfolio,
	});
	queryClient.setQueryData(factoryScoreboardQueryOptions().queryKey, {
		data: factories,
		since: "2026-09-03T00:00:00.000Z",
	});
	queryClient.setQueryData(workNeedsYouInteractionsQueryOptions().queryKey, {
		data: interactions,
		nextCursor: null,
		hasMore: false,
		observedAt: "2026-09-10T00:00:00.000Z",
	} as never);
	queryClient.setQueryData(goalListQueryOptions().queryKey, {
		pages: [
			{
				data: [],
				pagination: { limit: 100, offset: 0, total: 0, hasMore: false },
			},
		],
		pageParams: [0],
	});
	queryClient.setQueryData(goalEpicListQueryOptions().queryKey, {
		pages: [{ data: [], nextCursor: null }],
		pageParams: [undefined],
	});
	return queryClient;
}

function render(queryClient: QueryClient, lead?: "projects") {
	return renderToStaticMarkup(
		<QueryClientProvider client={queryClient}>
			<PortfolioApp buckets={BUCKETS} lead={lead} />
		</QueryClientProvider>,
	);
}

it("leads with the project list when opened as Projects", () => {
	const headings = (lead?: "projects") =>
		[
			...new DOMParser()
				.parseFromString(render(seededClient(), lead), "text/html")
				.querySelectorAll("h1, h2"),
		].map((node) => node.textContent);
	const projects = headings("projects");
	expect(projects[0]).toBe("Projects");
	expect(projects.filter((text) => text === "Projects")).toHaveLength(1);
	expect(projects.indexOf("Goals")).toBeGreaterThan(
		projects.indexOf("Active 5"),
	);
	const goals = headings();
	expect(goals.slice(0, 2)).toEqual(["Goals", "Goals"]);
	expect(goals.indexOf("Projects")).toBeLessThan(goals.indexOf("Active 5"));
});

describe("Projects list model", () => {
	const entries = projectListEntries(PORTFOLIO, BUCKETS);

	it("keeps every project, whatever its section or status", () => {
		expect(entries.map((entry) => entry.title)).toEqual([
			"Zeta",
			"Harbor tours",
			"Alpha",
			"Loose notes",
			"Old shop",
			"Placeholder",
		]);
		expect(entries.map((entry) => entry.section?.label ?? null)).toEqual([
			"Side",
			"Projects",
			"Projects",
			null,
			"Active",
			"Leads",
		]);
	});

	it("counts open and done work and drops placeholder briefs", () => {
		const harbor = entries[1]!;
		expect(harbor.brief).toBe("Run weekend harbor tours");
		expect([harbor.open, harbor.done]).toEqual([3, 0]);
		expect(entries[5]!.brief).toBeNull();
		expect(entries[5]!.org).toBe("acme-demo");
	});

	it("groups by status in a fixed order and folds finished groups", () => {
		const groups = groupProjectsByStatus(entries);
		expect(groups.map((group) => [group.label, group.entries.length])).toEqual([
			["Active", 5],
			["Archived", 1],
		]);
		expect(groups.map((group) => group.collapsed)).toEqual([false, true]);
	});

	it("filters by words, section, and who it concerns", () => {
		const titles = (filter: Partial<ProjectListFilter>, me?: string) =>
			filterProjects(
				entries,
				{ query: "", who: "all", section: null, ...filter },
				me,
			).map((entry) => entry.title);
		expect(titles({ query: "harbor TOURS" })).toEqual(["Harbor tours"]);
		expect(titles({ query: "side" })).toEqual(["Zeta"]);
		expect(titles({ section: "projects" })).toEqual(["Harbor tours", "Alpha"]);
		expect(titles({ who: "mine" }, "owner-1")).toHaveLength(6);
		expect(titles({ who: "mine" })).toEqual([]);
		const withQuestion = projectListEntries(PORTFOLIO, BUCKETS, [
			interaction(1, "open", PROJECTS[2]!.id),
		]);
		expect(
			filterProjects(withQuestion, {
				query: "",
				who: "needs_you",
				section: null,
			}).map((entry) => entry.title),
		).toEqual(["Alpha"]);
	});

	it("lists only sections that hold a project", () => {
		expect(usedSections(entries, BUCKETS).map((bucket) => bucket.key)).toEqual([
			"projects",
			"active",
			"leads",
			"side",
		]);
	});

	it("shows a target date only when one is set, and flags a missed one", () => {
		expect(projectTargetLabel(null)).toBeNull();
		expect(projectTargetLabel("  ")).toBeNull();
		expect(projectTargetLabel("2026-10-23")).toMatch(/2026/);
		expect(projectTargetLabel("End of Q4")).toBe("End of Q4");
		const picked = projectTargetDay("2026-10-23")!;
		expect(projectTargetValue(picked)).toBe("2026-10-23");
		expect(projectTargetDay("End of Q4")).toBeUndefined();
		const now = new Date("2026-10-25T12:00:00.000Z");
		const project = PROJECTS[0]!;
		expect(
			isProjectOverdue({ ...project, targetDate: "2026-10-24" }, now),
		).toBe(true);
		expect(
			isProjectOverdue({ ...project, targetDate: "2026-10-25" }, now),
		).toBe(false);
		expect(
			isProjectOverdue(
				{ ...project, status: "done", targetDate: "2026-10-01" },
				now,
			),
		).toBe(false);
	});

	it("links cross-org entries to that organization's Projects", () => {
		expect(crossOrgPortfolioUrl("acme-demo")).toBe(
			"https://acme-demo.os.tedix.dev/work?tab=planned&plan=projects",
		);
		expect(crossOrgPortfolioUrl("not a slug")).toBeNull();
	});

	it("takes the first meaningful description line as the brief", () => {
		expect(projectBriefLine("\n## Run tours\nmore")).toBe("Run tours");
		expect(projectBriefLine("  \n- first item")).toBe("first item");
		expect(projectBriefLine(null)).toBeNull();
	});
});

describe("PortfolioApp", () => {
	it.each(["goals", "epics"] as const)(
		"waits for Retry after a failed next page of %s",
		async (source) => {
			const client = seededClient();
			client.setDefaultOptions({
				queries: { retry: false, staleTime: Infinity, retryOnMount: false },
			});
			const options =
				source === "goals"
					? goalListQueryOptions()
					: goalEpicListQueryOptions();
			const data = {
				pages: [
					source === "goals"
						? {
								data: [],
								pagination: { limit: 100, offset: 0, total: 1, hasMore: true },
							}
						: {
								data: [],
								nextCursor: { at: "2026-09-01T00:00:00Z", id: ORG_ID },
							},
				],
				pageParams: [source === "goals" ? 0 : undefined],
			};
			client.setQueryData<unknown>(options.queryKey, data);
			const query = client
				.getQueryCache()
				.find({ queryKey: options.queryKey })!;
			query.setState({
				status: "error",
				error: new Error("Next page unavailable"),
			});
			const fetch = vi.spyOn(query, "fetch").mockResolvedValue(data);
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);
			try {
				await act(async () =>
					root.render(
						<QueryClientProvider client={client}>
							<PortfolioApp />
						</QueryClientProvider>,
					),
				);
				expect(host.textContent).toContain("Goals unavailable");
				expect(fetch).not.toHaveBeenCalled();
				const retry = [...host.querySelectorAll("button")].find(
					(button) => button.textContent === "Retry",
				);
				expect(retry).toBeDefined();
				await act(async () => retry!.click());
				expect(fetch).toHaveBeenCalledTimes(1);
			} finally {
				await act(async () => root.unmount());
				fetch.mockRestore();
				host.remove();
				client.clear();
			}
		},
	);

	it("shows a failed goal read while another read or page is still pending", () => {
		const html = renderToStaticMarkup(
			<GoalsOverview
				goals={[]}
				projects={[]}
				epics={[]}
				pending
				error={new Error("Next page unavailable")}
				onRetry={() => {}}
			/>,
		);
		expect(html).toContain("Goals unavailable");
		expect(html).toContain('data-slot="load-error"');
		expect(html).toContain("Retry");
		expect(html).not.toContain("No goals yet");
	});

	it("shows the accountable owner for both person-owned and tedi-owned goals", () => {
		const goalId = "55555555-5555-4555-8555-555555555555";
		const ownerUserId = "goal-owner";
		const goal = {
			id: goalId,
			tediId: null,
			accountableOwnerType: "user",
			accountableOwnerId: ownerUserId,
			orgId: ORG_ID,
			purposeCharterId: null,
			title: "Customers trust every export",
			description: null,
			approach: null,
			successCriteria: "Every export is verified before delivery.",
			constraints: null,
			type: "standing",
			status: "active",
			riskLevel: "medium",
			priority: 1,
			gateConfig: null,
			budgetConfig: null,
			progress: null,
			createdAt: "2026-11-01T00:00:00.000Z",
			updatedAt: null,
			completedAt: null,
		} as const;
		const project = projectRow(9, "Goal project", null, {
			objectiveId: goalId,
		});
		const html = renderToStaticMarkup(
			<WorkActorDirectoryContext.Provider
				value={
					new Map([
						[`user:${ownerUserId}`, { name: "Alex" }],
						[`tedi:${TEDI_ID}`, { name: "Nova" }],
					])
				}
			>
				<GoalsOverview
					goals={[
						goal,
						{
							...goal,
							id: "77777777-7777-4777-8777-777777777777",
							tediId: TEDI_ID,
							accountableOwnerType: "tedi",
							accountableOwnerId: TEDI_ID,
							title: "Operational goal",
						},
					]}
					projects={[portfolioRow(project)]}
					epics={[
						{
							id: "66666666-6666-4666-8666-666666666666",
							orgId: ORG_ID,
							projectId: project.id,
							objectiveId: goalId,
							kind: "operations",
							title: "Verified export rollout",
							description: null,
							stage: "executing",
							accountableOwnerType: "tedi",
							accountableOwnerId: TEDI_ID,
							openedAt: "2026-11-01T00:00:00.000Z",
							targetResolutionAt: null,
							proofRef: null,
							closedAt: null,
							createdAt: "2026-11-01T00:00:00.000Z",
							updatedAt: null,
							version: 1,
						},
					]}
				/>
			</WorkActorDirectoryContext.Provider>,
		);

		expect(html).toContain("Customers trust every export");
		expect(html).toContain("Every export is verified before delivery.");
		expect(html).toMatch(/>Owner<\/dt><dd[^>]*>Alex<\/dd>/);
		expect(html).toMatch(/>Owner<\/dt><dd[^>]*>Nova<\/dd>/);
		expect(html).toContain("Active");
		expect(html).toContain(`href="/work/projects/${project.id}"`);
		expect(html).toContain(
			'href="/work/cases/66666666-6666-4666-8666-666666666666"',
		);
	});

	it("retains the full factory name as the link's accessible text", () => {
		const name =
			"Daily harbor operations digest and outstanding supplier follow-ups";
		const doc = new DOMParser().parseFromString(
			render(seededClient({ factories: [factory({ name })] })),
			"text/html",
		);
		const link = doc.querySelector<HTMLAnchorElement>("[data-factory] a")!;
		expect(link.textContent).toBe(name);
		expect(link.getAttribute("href")).toBe("/skills/skill-digest/runs");
		expect(link.querySelector('[aria-hidden="true"]')).toBeNull();
	});

	it("lists every active project by status, ahead of factories", () => {
		const doc = new DOMParser().parseFromString(
			render(seededClient()),
			"text/html",
		);
		expect(doc.querySelector("h2")?.textContent).toBe("Goals");
		expect(doc.body.textContent).toContain(
			"All 6 projects in this organization, 5 active.",
		);
		const factories = doc.querySelector(
			'[aria-labelledby="portfolio-factories-title"]',
		)!;
		const active = doc.querySelector('[data-project-group="active"]')!;
		expect(active.querySelectorAll("[data-project-row]")).toHaveLength(5);
		expect(active.compareDocumentPosition(factories) & 4).toBe(4);
		const archived = doc.querySelector('[data-project-group="archived"]')!;
		expect(archived.textContent).toContain("Archived");
		expect(archived.compareDocumentPosition(factories) & 4).toBe(4);
		expect(doc.querySelectorAll("[data-factory]")).toHaveLength(
			FACTORIES.length,
		);
		expect(doc.body.textContent).not.toContain("Unsorted");
	});

	it("shows section, health, brief, progress and cross-org link on a row", () => {
		const doc = new DOMParser().parseFromString(
			render(seededClient()),
			"text/html",
		);
		const harbor = doc.querySelector(
			`[data-project-row="${PROJECTS[1]!.id}"]`,
		)!;
		expect(harbor.textContent).toContain("Run weekend harbor tours");
		expect(harbor.textContent).toContain("Projects");
		expect(harbor.textContent).toContain("At risk");
		expect(harbor.textContent).toContain("3 open · 0 done");
		expect(harbor.querySelector("[data-project-progress]")).not.toBeNull();
		const placeholder = doc.querySelector(
			`[data-project-row="${PROJECTS[5]!.id}"]`,
		)!;
		expect(placeholder.textContent).not.toContain("No records yet");
		expect(placeholder.textContent).toContain("No tasks yet");
		expect(placeholder.textContent).toContain("in acme-demo");
		expect(
			placeholder
				.querySelector('a[href*="acme-demo.os.tedix.dev"]')
				?.getAttribute("href"),
		).toBe("https://acme-demo.os.tedix.dev/work?tab=planned&plan=projects");
	});

	it("names the owner and never prints a raw id", () => {
		const client = seededClient();
		const named = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<WorkActorDirectoryContext.Provider
					value={new Map([["user:owner-1", { name: "Sample Owner" }]])}
				>
					<PortfolioApp buckets={BUCKETS} />
				</WorkActorDirectoryContext.Provider>
			</QueryClientProvider>,
		);
		expect(named).toContain('data-project-owner="Sample Owner"');
		const unnamed = render(client);
		expect(unnamed).not.toContain("owner-1");
		expect(unnamed).not.toContain("Name unavailable");
	});

	it("shows the target date and the question count only when set", () => {
		const project = PROJECTS[1]!;
		const html = render(
			seededClient({
				portfolio: PORTFOLIO.map((row) =>
					row.project.id === project.id
						? {
								...row,
								project: { ...project, targetDate: "2099-01-31" },
							}
						: row,
				),
				interactions: Array.from({ length: 2 }, (_, index) =>
					interaction(index + 1, "open", project.id),
				),
			}),
		);
		const doc = new DOMParser().parseFromString(html, "text/html");
		const row = doc.querySelector(`[data-project-row="${project.id}"]`)!;
		expect(row.textContent).toContain("Due ");
		expect(row.textContent).toContain("2 questions for you");
		expect(html).not.toContain("Horizon");
		expect(html).not.toContain("Not recorded");
		expect(html.match(/Due /g)).toHaveLength(1);
	});

	it("opens the folded Archived group on click", async () => {
		const queryClient = seededClient();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={queryClient}>
						<PortfolioApp buckets={BUCKETS} />
					</QueryClientProvider>,
				),
			);
			const trigger = [...host.querySelectorAll("button")].find((button) =>
				button.textContent?.startsWith("Archived"),
			);
			if (!trigger) throw new Error("Archived disclosure missing");
			await act(async () => trigger.click());
			const archived = host.querySelector('[aria-label="Archived projects"]');
			expect(archived?.textContent).toContain("Old shop");
		} finally {
			await act(async () => root.unmount());
			host.remove();
			queryClient.clear();
		}
	});

	it("gives project, factory and cross-org links a 44px phone target", () => {
		const runId = "11111111-1111-4111-8111-111111111111";
		const doc = new DOMParser().parseFromString(
			render(
				seededClient({
					factories: [
						factory({
							verdict: "failing",
							verdictReason: `Run ${runId} failed: provider timeout`,
						}),
					],
				}),
			),
			"text/html",
		);
		const targets = [
			'[data-project-row] a[href^="/work/projects/"]',
			'[data-factory] a[href^="/work/"]',
			`[data-factory] a[href="/work/runs/${runId}"]`,
			'a[href^="https://acme-demo.os.tedix.dev"]',
		];
		for (const selector of targets) {
			const links = [...doc.querySelectorAll(selector)];
			expect(links.length, selector).toBeGreaterThan(0);
			for (const link of links)
				expect(link.className, selector).toMatch(
					/tap-target-y|max-sm:min-h-11/,
				);
		}
	});

	it("renders factory groups in a Kumo Grid, adapts one-group layout, and links failures without exposing run identifiers", () => {
		const runId = "11111111-1111-4111-8111-111111111111";
		const doc = new DOMParser().parseFromString(
			render(
				seededClient({
					factories: [
						factory({
							verdict: "failing",
							verdictReason: `Run ${runId} failed: provider timeout`,
						}),
					],
				}),
			),
			"text/html",
		);
		expect(doc.body.textContent).toContain("Last run failed: provider timeout");
		expect(doc.body.textContent).not.toContain(runId);
		expect(doc.querySelector(`a[href="/work/runs/${runId}"]`)).not.toBeNull();
		const grid = doc.querySelector('[data-factory-grid][data-slot="grid"]');
		expect(grid).not.toBeNull();
		expect(grid?.className).not.toContain("columns-");
		// One tedi group fills the full width instead of leaving empty multi-column tracks.
		expect(grid?.className).not.toContain("grid-cols-2");
		expect(grid?.className).not.toContain("grid-cols-3");
		const card = doc.querySelector('[aria-label="Nova skills"]');
		expect(card?.className).not.toContain("break-inside-avoid");
		expect(card?.parentElement?.getAttribute("data-slot")).toBe("grid-item");
	});

	it("lays out multiple factory groups in row-major Kumo Grid order", () => {
		const doc = new DOMParser().parseFromString(
			render(
				seededClient({
					factories: [
						factory({ id: "skill-a", name: "Alpha digest", tediName: "Alpha" }),
						factory({ id: "skill-b", name: "Beta digest", tediName: "Beta" }),
						factory({ id: "skill-c", name: "Gamma digest", tediName: "Gamma" }),
					],
				}),
			),
			"text/html",
		);
		const grid = doc.querySelector('[data-factory-grid][data-slot="grid"]');
		expect(grid?.className).toContain("md:grid-cols-2");
		expect(grid?.className).toContain("lg:grid-cols-3");
		const groupLabels = [
			...doc.querySelectorAll(
				'[data-factory-grid] [data-slot="grid-item"] ul[aria-label]',
			),
		].map((node) => node.getAttribute("aria-label"));
		expect(groupLabels).toEqual([
			"Alpha skills",
			"Beta skills",
			"Gamma skills",
		]);
		const focusableOrder = [
			...doc.querySelectorAll<HTMLAnchorElement>(
				"[data-factory-grid] [data-factory] a[href^='/skills/']",
			),
		].map((link) => link.textContent);
		expect(focusableOrder).toEqual([
			"Alpha digest",
			"Beta digest",
			"Gamma digest",
		]);
	});

	it("shows a status filter only when failing or not-firing skills exist and filters groups interactively", async () => {
		const healthyDoc = new DOMParser().parseFromString(
			render(
				seededClient({
					factories: [factory({ id: "skill-ok", verdict: "healthy" })],
				}),
			),
			"text/html",
		);
		expect(
			healthyDoc.querySelector('[aria-label="Filter skills by status"]'),
		).toBeNull();

		const queryClient = seededClient({
			factories: [
				factory({
					id: "skill-ok",
					name: "Healthy digest",
					tediName: "Alpha",
					verdict: "healthy",
				}),
				factory({
					id: "skill-bad",
					name: "Broken digest",
					tediName: "Beta",
					verdict: "failing",
					verdictReason: "Provider timeout",
				}),
				factory({
					id: "skill-silent",
					name: "Silent digest",
					tediName: "Gamma",
					verdict: "not_firing",
					verdictReason: "The schedule was due and did not fire.",
				}),
			],
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={queryClient}>
						<PortfolioApp buckets={BUCKETS} />
					</QueryClientProvider>,
				),
			);
			const filterGroup = host.querySelector(
				'[aria-label="Filter skills by status"]',
			);
			expect(filterGroup).not.toBeNull();
			const failingBtn = [...filterGroup!.querySelectorAll("button")].find(
				(button) => button.textContent === "Failing (1)",
			);
			expect(failingBtn).toBeDefined();
			await act(async () => failingBtn!.click());
			expect(host.querySelectorAll("[data-factory]")).toHaveLength(1);
			expect(
				host.querySelector('[data-factory="skill_loop:skill-bad"]'),
			).not.toBeNull();
			// Filtered to 1 group: collapses to single-column full-width layout.
			const grid = host.querySelector('[data-factory-grid][data-slot="grid"]');
			expect(grid?.className).not.toContain("lg:grid-cols-3");
		} finally {
			await act(async () => root.unmount());
			host.remove();
			queryClient.clear();
		}
	});

	it("scores each factory by tedi and flags one running but idle", () => {
		const doc = new DOMParser().parseFromString(
			render(seededClient()),
			"text/html",
		);
		const nova = doc.querySelector('[aria-label="Nova skills"]');
		const digest = nova?.querySelector(
			'[data-factory="skill_loop:skill-digest"]',
		);
		expect(digest?.textContent).toContain("7 runs · 2 results · 1 closed");
		expect(
			digest?.querySelector('a[href="/skills/skill-digest/runs"]'),
		).not.toBeNull();
		expect(
			digest?.querySelector('a[href="/outputs/output-brief"]')?.textContent,
		).toBe("Weekly brief");
		expect(digest?.textContent).not.toContain("Idle");
		const crm = doc.querySelector(
			'[aria-label="No tedi skills"] [data-factory="blueprint:bp-crm"]',
		);
		expect(crm?.textContent).toContain("Idle");
		expect(crm?.textContent).toContain("Nothing produced yet");
		expect(crm?.querySelector('a[href="/blueprints"]')).not.toBeNull();
	});

	it("marks paused loops, counts in the singular and folds unused Templates into one link", () => {
		const doc = new DOMParser().parseFromString(
			render(
				seededClient({
					factories: [
						factory({
							id: "skill-off",
							paused: true,
							runs: 1,
							succeeded: 1,
							outputs: 1,
						}),
						factory({
							kind: "blueprint",
							id: "bp-unused",
							name: "Unused template",
							tediId: null,
							tediName: null,
							cron: null,
							runs: 0,
							succeeded: 0,
							lastResult: null,
						}),
					],
				}),
			),
			"text/html",
		);
		const paused = doc.querySelector('[data-factory="skill_loop:skill-off"]');
		expect(paused?.textContent).toContain("Paused");
		expect(paused?.textContent).toContain("1 run · 1 result ·");
		expect(
			doc.querySelector('[data-factory="blueprint:bp-unused"]'),
		).toBeNull();
		expect(doc.querySelector('a[href="/blueprints"]')?.textContent).toBe(
			"1 Template with no runs",
		);
	});

	it("shows a loop's health verdict, with failing and not firing called out", () => {
		const doc = new DOMParser().parseFromString(
			render(
				seededClient({
					factories: [
						factory({
							id: "skill-ok",
							idle: true,
							verdict: "healthy",
							verdictReason: "Run r1 succeeded and delivered 1 result.",
						}),
						factory({
							id: "skill-bad",
							verdict: "failing",
							verdictReason: "Run r2 failed: provider timeout",
						}),
						factory({
							id: "skill-silent",
							verdict: "not_firing",
							verdictReason: "The schedule was due and did not fire.",
						}),
					],
				}),
			),
			"text/html",
		);
		const ok = doc.querySelector('[data-factory="skill_loop:skill-ok"]');
		expect(ok?.textContent).toContain("Healthy");
		expect(ok?.textContent).not.toContain("Idle");
		const bad = doc.querySelector('[data-factory="skill_loop:skill-bad"]');
		expect(bad?.textContent).toContain("Failing");
		expect(bad?.textContent).toContain("Run r2 failed: provider timeout");
		const silent = doc.querySelector(
			'[data-factory="skill_loop:skill-silent"]',
		);
		expect(silent?.textContent).toContain("Not firing");
		expect(doc.querySelector("[data-factory-problems]")?.textContent).toBe(
			"1 failing · 1 not firing",
		);
	});

	it("keeps tedis in server order with unassigned factories in their own group", () => {
		expect(
			groupFactories(FACTORIES).map((group) => [
				group.tedi,
				group.factories.map((row) => row.id),
			]),
		).toEqual([
			["Nova", ["skill-digest"]],
			["No tedi", ["bp-crm"]],
		]);
	});

	it("shows actionable serialized failure messages", () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false, retryOnMount: false } },
		});
		const query = queryClient
			.getQueryCache()
			.build(queryClient, projectPortfolioQueryOptions());
		query.setState({
			status: "error",
			error: { message: "Project access denied. Sign in again." } as Error,
		});
		const html = render(queryClient);
		expect(html).toContain("Projects unavailable");
		expect(html).toContain("Project access denied. Sign in again.");
	});
});

describe("Work landing", () => {
	it("mounts the installed Work apps instead of redirecting to Attention", () => {
		expect(WorkIndexRoute.options.component).toBeDefined();
		expect(WorkIndexRoute.options.beforeLoad).toBeUndefined();
	});
});

describe("isPlaceholderBrief", () => {
	it("treats a brief that mentions the placeholder phrase as empty", () => {
		expect(isPlaceholderBrief("No records yet; owner to define")).toBe(true);
		expect(
			isPlaceholderBrief(
				"Portfolio bucket: Leads. No records yet; owner to define purpose.",
			),
		).toBe(true);
		expect(isPlaceholderBrief("Weekly winners report for the shop team.")).toBe(
			false,
		);
	});
});
