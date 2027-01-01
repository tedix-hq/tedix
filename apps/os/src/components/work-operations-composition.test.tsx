/** Reads resolve from a fake API keyed by procedure path. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import type { ListOfficeActivityResultSchema } from "@tedix/api-contract/schemas/office-activity";
import type { WorkMap } from "@tedix/api-contract/schemas/work-map";
import type { output } from "zod";
import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
	calls: [] as Array<{ path: string; input: unknown }>,
	reads: {} as Record<string, unknown>,
}));
vi.mock("@/lib/api", () => {
	const client = (path: string[]): unknown =>
		new Proxy(
			(input: unknown) => {
				const key = path.join(".");
				api.calls.push({ path: key, input });
				const read = api.reads[key];
				const result = typeof read === "function" ? read(input) : read;
				if (result instanceof Error) return Promise.reject(result);
				if (key in api.reads) return Promise.resolve(result);
				if (key === "agentTurnTriage.listLessons")
					return Promise.resolve({ lessons: [] });
				return Promise.resolve({
					data: [],
					nextCursor: null,
					pagination: { total: 0 },
				});
			},
			{
				get: (_target, name) =>
					typeof name === "string" ? client([...path, name]) : undefined,
			},
		);
	return { osApi: client([]), osWorkListReadApi: client([]) };
});
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	Link: ({
		to,
		params: _params,
		children,
		...rest
	}: {
		to: string;
		params?: unknown;
		children?: ReactNode;
	}) => (
		<a href={to} {...rest}>
			{children}
		</a>
	),
}));

vi.mock("./decision-deck-app", () => ({ DecisionDeckApp: () => null }));

const { WorkDispatchApp } = await import("./work-dispatch-app");
const { UsageBudgets } = await import("./usage-budgets");
const { WorkDashboardApp } = await import("./work-dashboard-app");
const { WorkMapApp } = await import("./work-map-app");
const { WorkItemPage } = await import("./work-item-page");
const { HomeChildRunsPanel } = await import("./home-child-runs-panel");
const { WorkProjectGoalsPage } = await import("./work-project-goals-page");
const { AgentsApp } = await import("./work-agents-page");
const { OfficeApp } = await import("./work-office-page");
const { OfficeActivityTimeline } = await import("./office-activity-timeline");
const { OfficeSummary, TodayTiles } = await import("./office-summary");
const { CreditAllowanceApp } = await import("./credit-allowance-app");
const { ConversationUsageRing } = await import("./chat-usage-line");
const { DocumentSourceTasks } = await import("./document-source-tasks");
const { DocTaskDialog, NewTaskDialog } = await import("./new-task-dialog");
const { TaskImportDialog } = await import("./task-import-dialog");

afterEach(() => {
	api.calls.length = 0;
	api.reads = {};
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

/** Emulate a phone (`max-width: 767px`) or a desktop viewport. */
function viewport(mobile: boolean) {
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: mobile && query.includes("max-width: 767px"),
		media: query,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
		onchange: null,
		dispatchEvent: () => false,
	}));
}

async function mount(element: ReactNode) {
	if (typeof window.matchMedia !== "function") viewport(false);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
			mutations: { retry: false },
		},
	});
	const host = document.createElement("div");
	const rootRoute = createRootRoute();
	const route = createRoute({
		getParentRoute: () => rootRoute,
		path: "/test",
		component: () => element,
	});
	const router = createRouter({
		routeTree: rootRoute.addChildren([route]),
		history: createMemoryHistory({ initialEntries: ["/test"] }),
	});
	await router.load();
	document.body.append(host);
	const root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<RouterProvider router={router} />
			</QueryClientProvider>,
		),
	);
	await settle();
	const field = (label: string) => {
		const labelElement = [...host.querySelectorAll("label")].find((candidate) =>
			candidate.textContent?.trim().startsWith(label),
		);
		if (!labelElement) {
			const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(
				`input[aria-label="${label}"],textarea[aria-label="${label}"]`,
			);
			if (input) return input;
			throw new Error(`no field labelled ${label}`);
		}
		return host.querySelector<HTMLInputElement | HTMLTextAreaElement>(
			`#${CSS.escape(labelElement.htmlFor)}`,
		)!;
	};
	const type = async (label: string, value: string) => {
		const input = field(label);
		const prototype =
			input instanceof HTMLTextAreaElement
				? HTMLTextAreaElement.prototype
				: HTMLInputElement.prototype;
		await act(async () => {
			Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
				input,
				value,
			);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};
	const submit = async (buttonText: string) => {
		const button = [...host.querySelectorAll("button")].find(
			(candidate) => candidate.textContent?.trim() === buttonText,
		);
		if (!button) throw new Error(`no submit button ${buttonText}`);
		await act(async () => {
			if (button.form) button.form.requestSubmit();
			else button.click();
		});
		await settle();
	};
	const unmount = async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	};
	return { host, type, submit, unmount };
}

async function settle() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

const mutations = (path: string) =>
	api.calls.filter((call) => call.path === path).map((call) => call.input);

function ChatUsageWithSettlement() {
	const [settledRunCount, setSettledRunCount] = useState(0);
	return (
		<>
			<ConversationUsageRing
				conversationId="chat"
				settledRunCount={settledRunCount}
			/>
			<button type="button" onClick={() => setSettledRunCount(1)}>
				Settle chat run
			</button>
		</>
	);
}

it("groups a nested Work Map epic under its project objective without listing it twice", async () => {
	api.reads["externalAgentIdentity.listPrincipals"] = [];
	const root = {
		id: "root",
		title: "Parent epic",
		disposition: "accepted",
		parentId: null,
		projectId: "project",
		objectiveId: null,
		progress: { total: 1, completed: 0, cancelled: 0, open: 1, percentDone: 0 },
	} as const;
	const nested = {
		...root,
		id: "nested",
		title: "Nested epic",
		parentId: "root",
	};
	api.reads["workMap.read"] = {
		organizationId: "org",
		readAt: "2026-12-01T00:00:00Z",
		stalledAfterHours: 12,
		truncated: false,
		objectives: [{ id: "objective", title: "Keep work visible" }],
		projects: [{ id: "project", name: "Work Map", objectiveId: "objective" }],
		epics: [root, nested],
		items: [
			{
				id: nested.id,
				title: nested.title,
				disposition: nested.disposition,
				parentId: nested.parentId,
				projectId: nested.projectId,
				objectiveId: null,
				priority: "normal",
				executor: null,
				attemptState: null,
				lastEventAt: null,
				signals: [],
			},
		],
		lanes: [],
		notMoving: [],
	} satisfies WorkMap;

	const { host, unmount } = await mount(
		<WorkMapApp config={{ version: 1, stalledAfterHours: 12 }} />,
	);
	try {
		const purpose = host.querySelector('[aria-labelledby="work-map-purpose"]');
		expect(purpose?.textContent).toContain("Objective: Keep work visible");
		const epicTriggers = Array.from(purpose?.querySelectorAll("button") ?? []);
		expect(
			epicTriggers
				.find((button) => button.textContent?.includes("Parent epic"))
				?.closest("li")?.textContent,
		).toContain("Nested epic");
		expect(
			purpose?.querySelector('li > a[href="/work/items/nested"]'),
		).toBeNull();
	} finally {
		await unmount();
	}
});

it("shows the member's hand-in and send-back without a directory or stale Check message", async () => {
	const id = "44444444-4444-4444-8444-444444444444";
	const at = "2026-12-01T00:00:00Z";
	api.reads["workItems.getProposalVerdict"] = null;
	api.reads["workItems.matchRules"] = { rules: [] };
	api.reads["workItems.getReadiness"] = {
		state: "evaluation_required",
		reasons: [
			{ detail: "Handed in. Waiting for an independent Check to be assigned." },
		],
	};
	for (const state of ["submitted", "returned", "completed"]) {
		const returned = state === "returned";
		api.reads["workItems.getById"] = {
			workItem: {
				id,
				title: "Review receipt",
				disposition: state === "completed" ? "completed" : "accepted",
				reviewPolicy: "none",
				workKind: "task",
				priority: "normal",
				createdAt: at,
				executorType: "human",
				requiredCapabilities: [],
				requiredAuthorities: [],
				handedInAt: returned ? null : at,
				metadata: {
					humanHandInBy: "member",
					humanHandInReviewerNames: ["the organization owner"],
					handInFeedback: returned ? { reason: "Add the receipt" } : null,
				},
			},
			handedInByMe: !returned,
			comments: [],
		};
		const { host, unmount } = await mount(<WorkItemPage itemId={id} />);
		try {
			expect(host.textContent).toContain(
				returned
					? "What needs to changeAdd the receipt"
					: state === "completed"
						? "Handed in by you"
						: "Handed in by you · Waiting for review: the organization owner",
			);
			expect(host.textContent).not.toContain(
				"Waiting for an independent Check",
			);
		} finally {
			await unmount();
		}
	}
});

it.each([
	{
		reason: "There is no active project.",
		recommendation: "File this proposal under an active project.",
		expected: "",
		isProposer: false,
		declineEffect:
			"Cancels it and shares any reason you give with the proposer.",
	},
	{
		reason: "Declared risk is high.",
		recommendation: "Review the risk before accepting.",
		expected: "Recommended: Review the risk before accepting.",
		isProposer: false,
		declineEffect:
			"Cancels it and shares any reason you give with the proposer.",
	},
	{
		reason: "Declared risk is high.",
		recommendation: "",
		expected: "",
		isProposer: true,
		declineEffect: "Cancels the task.",
	},
])(
	"explains a proposal before the owner decides ($reason)",
	async ({ reason, recommendation, expected, isProposer, declineEffect }) => {
		const id = "44444444-4444-4444-8444-444444444444";
		api.reads["userSettings.getContext"] = {
			organization: { id: "org" },
			authority: { role: "owner" },
		};
		api.reads["externalAgentIdentity.listPrincipals"] = [];
		api.reads["workItems.getReadiness"] = { reasons: [] };
		api.reads["workItems.matchRules"] = { rules: [] };
		api.reads["workItems.getProposalVerdict"] = {
			status: "current",
			verdict: { decision: "hold", reason, recommendation },
			reversible: true,
		};
		api.reads["workItems.getById"] = {
			comments: [],
			canWithdraw: isProposer,
			workItem: {
				id,
				orgId: "org",
				title: "Review the member's proposal",
				disposition: "proposed",
				workKind: "task",
				priority: "normal",
				createdAt: "2026-12-01T00:00:00Z",
				version: 2,
				requiredCapabilities: [],
				requiredAuthorities: [],
				accountableOwnerType: "user",
				accountableOwnerId: "member",
			},
		};
		const { host, unmount } = await mount(<WorkItemPage itemId={id} />);
		try {
			const accept = [...host.querySelectorAll("button")].find(
				(button) => button.textContent === "Accept",
			);
			const copy = accept?.parentElement?.previousElementSibling;
			expect(copy?.textContent).toBe(
				`What each choice doesAcceptAdds it to Accepted work. Nobody is chosen yet, so it waits for an agent on a connected computer. To give it to Tedi or a person, choose them first.Decline${declineEffect}${expected}`,
			);
			expect(copy?.previousElementSibling?.textContent).toBe(
				"You can decide whether to take on this task.",
			);
			expect(accept?.parentElement?.textContent).toContain("Decline");
			expect(host.textContent).not.toMatch(
				/needs to accept this|Reverse verdict|Held for review|File this proposal/,
			);
		} finally {
			await unmount();
		}
	},
);

it("shows a document handed in from chat as a task result awaiting review", async () => {
	const id = "44444444-4444-4444-8444-444444444444";
	const outputId = "55555555-5555-4555-8555-555555555555";
	const at = "2026-12-29T08:46:00Z";
	api.reads["userSettings.getContext"] = {
		organization: { id: "org" },
		authority: { role: "owner" },
	};
	api.reads["workItems.getReadiness"] = {
		ready: false,
		reasons: [{ code: "evaluation_required", detail: "Waiting for review" }],
	};
	api.reads["workItems.getProposalVerdict"] = null;
	api.reads["workItems.matchRules"] = { rules: [] };
	api.reads["workItems.listAttempts"] = { data: [], nextCursor: null };
	api.reads["externalAgentIdentity.listPrincipals"] = [];
	api.reads["workItems.getById"] = {
		comments: [],
		canComplete: true,
		workItem: {
			id,
			title: "Write a packing list",
			disposition: "accepted",
			workKind: "other",
			priority: "normal",
			createdAt: at,
			version: 2,
			requiredCapabilities: [],
			requiredAuthorities: [],
			reviewPolicy: "none",
			handedInAt: at,
			metadata: {
				chatTaskResultOutputId: outputId,
				humanHandInBy: "user",
				humanHandInReviewerNames: ["Alex"],
			},
		},
	};
	const { host, unmount } = await mount(<WorkItemPage itemId={id} />);
	try {
		expect(
			host.querySelector(`[aria-label="Task result"] a`)?.getAttribute("href"),
		).toBe(`/outputs/${outputId}`);
		expect(host.textContent).toContain("Waiting for review: Alex");
		expect(host.textContent).not.toContain("Ready for someone to pick up");
	} finally {
		await unmount();
	}
});

it.each(["Alder Studio", "Workspace unavailable", "No workspace"])(
	"labels a task's workspace as %s",
	async (label) => {
		const id = "44444444-4444-4444-8444-444444444444";
		const workspaceId = "55555555-5555-4555-8555-555555555555";
		api.reads["workItems.getReadiness"] = { reasons: [] };
		api.reads["workItems.getProposalVerdict"] = null;
		api.reads["workItems.matchRules"] = { rules: [] };
		api.reads["externalAgentIdentity.listPrincipals"] = [];
		api.reads["workItems.getById"] = {
			comments: [],
			project: { id: "project", name: "Launch plan" },
			workItem: {
				id,
				title: "Review launch notes",
				disposition: "accepted",
				workKind: "other",
				priority: "normal",
				createdAt: "2026-12-01T00:00:00Z",
				version: 1,
				requiredCapabilities: [],
				requiredAuthorities: [],
				workspaceId: label === "No workspace" ? null : workspaceId,
			},
		};
		api.reads["osWorkspaces.workspaces.get"] =
			label === "Alder Studio"
				? { workspace: { id: workspaceId, name: label } }
				: new Error("Workspace not found");
		const { host, unmount } = await mount(<WorkItemPage itemId={id} />);
		try {
			expect(host.textContent).toContain(label);
			expect(host.textContent).toContain("Launch plan");
			const link = host.querySelector(`a[href="/workspace/${workspaceId}"]`);
			expect(link?.textContent).toBe(
				label === "Alder Studio" ? label : undefined,
			);
			expect(mutations("osWorkspaces.workspaces.get")).toEqual(
				label === "No workspace" ? [] : [{ workspaceId }],
			);
		} finally {
			await unmount();
		}
	},
);

it("explains a saved skill failure proposal without exposing the error until details are opened", async () => {
	const id = "44444444-4444-4444-8444-444444444444";
	const diagnostic =
		"Error: WorkflowToolsRefused: WORKFLOW_TOOLS_REFUSED: a tool capability in step call was wholly refused";
	api.reads["externalAgentIdentity.listPrincipals"] = [];
	api.reads["userSettings.getContext"] = {
		organization: { id: "org" },
		authority: { role: "owner" },
	};
	api.reads["workItems.getReadiness"] = { reasons: [] };
	api.reads["workItems.getProposalVerdict"] = null;
	api.reads["workItems.matchRules"] = { rules: [] };
	api.reads["workItems.getById"] = {
		comments: [],
		workItem: {
			id,
			orgId: "org",
			title: "Skill run failed: Daily report",
			disposition: "proposed",
			workKind: "incident",
			priority: "high",
			createdAt: "2026-12-01T00:00:00Z",
			version: 1,
			requiredCapabilities: [],
			requiredAuthorities: [],
			accountableOwnerType: "tedi",
			accountableOwnerId: "tedi",
			provenance: {
				source: "skills.reconcile.skillRunFailed",
				skillId: "daily-report",
				skillRunId: "failed-run",
			},
			description: `Skill workflow run record failed unattended.\n${diagnostic}`,
		},
	};
	const { host, unmount } = await mount(<WorkItemPage itemId={id} />);
	try {
		expect(host.textContent).toContain("Skill run failed: Daily report");
		expect(host.textContent).toContain(
			"Access to a tool it needs was refused.",
		);
		expect(host.textContent).toContain(
			"Adds the task to Accepted work. The skill does not run again.",
		);
		expect(host.textContent).toContain(
			"Recommended: Review the failed run before deciding.",
		);
		expect(host.textContent).not.toContain("needs to accept this");
		expect(
			host.querySelector('a[href="/skills/daily-report"]')?.textContent,
		).toBe("Open skill");
		expect(
			host.querySelector('a[href="/work/runs/failed-run"]')?.textContent,
		).toBe("Open failed run");
		const details = host.querySelector(
			'[aria-label="Why the skill stopped"] details',
		)!;
		expect(details.querySelector("summary")?.textContent).toBe(
			"Technical details",
		);
		expect(details.hasAttribute("open")).toBe(false);
		expect(details.textContent).toContain(diagnostic);
		expect(host.textContent?.split("WORKFLOW_TOOLS_REFUSED")).toHaveLength(2);
	} finally {
		await unmount();
	}
});

it("waits for confirmation before reopening the displayed cancelled human task", async () => {
	const id = "44444444-4444-4444-8444-444444444444";
	api.reads["externalAgentIdentity.listPrincipals"] = [];
	api.reads["userSettings.getContext"] = {
		organization: { id: "org" },
		authority: { role: "admin" },
	};
	api.reads["workItems.getById"] = {
		comments: [],
		workItem: {
			id,
			orgId: "org",
			title: "Review the draft",
			disposition: "cancelled",
			workKind: "other",
			priority: "normal",
			executorType: "human",
			acceptedAt: "2026-12-01T00:00:00Z",
			createdAt: "2026-12-01T00:00:00Z",
			version: 3,
			requiredCapabilities: [],
			requiredAuthorities: [],
		},
	};
	api.reads["workItems.getReadiness"] = { reasons: [] };
	const view = await mount(<WorkItemPage itemId={id} tab="runs" />);
	try {
		await act(async () =>
			view.host
				.querySelector<HTMLButtonElement>('[aria-label="More task actions"]')!
				.click(),
		);
		const action = [
			...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
		].find((el) => el.textContent === "Reopen task…");
		await act(async () => action!.click());
		const dialog = document.querySelector('[role="alertdialog"]')!;
		expect(dialog.textContent).toContain("No run will start");
		expect(mutations("workItems.reopenTask")).toEqual([]);
		const confirm = [...dialog.querySelectorAll("button")].find(
			(el) => el.textContent === "Reopen task",
		);
		await act(async () => confirm!.click());
		expect(mutations("workItems.reopenTask")).toEqual([
			{ id, expectedWorkItemVersion: 3 },
		]);
	} finally {
		await view.unmount();
	}
});

it("saves the selected namesake as owner using their membership user ID", async () => {
	const itemId = "44444444-4444-4444-8444-444444444444";
	let item = {
		id: itemId,
		orgId: "org",
		title: "Assign the work",
		disposition: "accepted",
		workKind: "coding",
		priority: "normal",
		createdAt: "2026-12-01T00:00:00Z",
		version: 1,
		accountableOwnerType: "user",
		accountableOwnerId: "current",
		requiredCapabilities: [],
		requiredAuthorities: [],
	};
	api.reads["userSettings.getContext"] = {
		organization: { id: "org" },
		authority: { role: "owner" },
	};
	api.reads["externalAgentIdentity.listPrincipals"] = [];
	api.reads["members.listMembers"] = {
		data: ["alex", "other-alex", "former-alex"].map((userId) => ({
			id: `member-${userId}`,
			userId,
			descopeUserId: `${userId}-login`,
			name: "Alex",
			email: `${userId}@example.test`,
			status: userId === "former-alex" ? "deactivated" : "active",
		})),
	};
	api.reads["workItems.getById"] = () => ({ workItem: item, comments: [] });
	api.reads["workItems.getReadiness"] = { reasons: [] };
	api.reads["workItems.updateSpecification"] = (input: {
		accountableOwnerId: string;
	}) => {
		item = { ...item, ...input, version: 2 };
		return item;
	};

	const page = <WorkItemPage itemId={itemId} tab="runs" />;
	const view = await mount(page);
	try {
		await view.submit("Change owner");
		await act(async () =>
			view.host
				.querySelector<HTMLElement>('[aria-label="Accountable owner"]')!
				.click(),
		);
		const options = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		];
		expect(options.map((option) => option.textContent)).toEqual([
			"Alex (alex@example.test)",
			"Alex (other-alex@example.test)",
		]);
		await act(async () => options[1]!.click());
		await view.submit("Save owner");
		expect(mutations("workItems.updateSpecification")).toEqual([
			{
				id: itemId,
				expectedWorkItemVersion: 1,
				accountableOwnerType: "user",
				accountableOwnerId: "other-alex",
			},
		]);
	} finally {
		await view.unmount();
	}
	const refreshed = await mount(page);
	try {
		expect(refreshed.host.textContent).toContain("Alex");
	} finally {
		await refreshed.unmount();
	}
});

it("shows the owner how to accept a first task and requires its project name", async () => {
	api.reads["userSettings.getContext"] = {
		organization: { id: "org" },
		authority: {
			authType: "user",
			role: "owner",
			permissions: ["tedis:update"],
		},
	};
	api.reads["members.listMembers"] = {
		data: [],
		pagination: { hasMore: false },
	};
	api.reads["projects.list"] = { data: [], pagination: { hasMore: false } };
	const view = await mount(<NewTaskDialog onClose={() => {}} />);
	try {
		const dialog = document.querySelector('[role="dialog"]')!;
		expect(dialog.textContent).toContain("accept this task on the next page");
		expect(
			dialog.querySelector<HTMLInputElement>('input[maxlength="200"]')
				?.required,
		).toBe(true);
	} finally {
		await view.unmount();
	}
});

it.each(["admin", "owner", "member"])(
	"proposes a dated workspace task with the assignment allowed for a %s",
	async (role) => {
		api.reads["userSettings.getContext"] = {
			organization: { id: "org" },
			authority: { authType: "user", role, permissions: [] },
		};
		api.reads["members.listMembers"] = {
			data: [
				{ userId: "alex", name: "Alex", status: "active", kind: "human" },
				{ userId: "bot", name: "Bot", status: "active", kind: "browser_agent" },
				{ userId: "former", name: "Former", status: "deactivated" },
			],
			pagination: { hasMore: false },
		};
		const view = await mount(
			<NewTaskDialog
				workspace={{
					id: "workspace",
					projects: [{ id: "project", name: "Project" }],
				}}
				onClose={() => {}}
			/>,
		);
		try {
			const form = document.querySelector<HTMLFormElement>(
				'[role="dialog"] form',
			)!;
			const title = form.querySelector("input")!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(title, "Review draft");
				title.dispatchEvent(new Event("input", { bubbles: true }));
			});
			const picker = form.querySelector<HTMLElement>(
				'[aria-label="Choose a person or agent"]',
			);
			if (role !== "member") {
				await act(async () => picker!.click());
				const options = [
					...document.querySelectorAll<HTMLElement>('[role="option"]'),
				];
				expect(options.map((option) => option.textContent)).toEqual([
					"Decide later",
					"Tedi",
					"Alex",
				]);
				await act(async () => options[role === "owner" ? 1 : 2]!.click());
			} else {
				expect(picker).toBeNull();
				expect(mutations("members.listMembers")).toEqual([]);
			}
			await act(async () =>
				form.querySelector<HTMLElement>('[aria-label="Due date"]')!.click(),
			);
			const day = document.querySelector<HTMLElement>("[data-day] button")!;
			const dueDate = day.closest<HTMLElement>("[data-day]")!.dataset.day;
			await act(async () => day.click());
			await act(async () => form.requestSubmit());
			await settle();
			expect(mutations("workItems.create")).toEqual([
				{
					title: "Review draft",
					projectId: "project",
					dueDate,
					idempotencyKey: expect.any(String),
					...(role === "admin"
						? {
								accountableOwnerType: "user",
								accountableOwnerId: "alex",
								executorReference: { type: "human", id: "human" },
							}
						: role === "owner"
							? { executorReference: { type: "tedi", id: "tedi" } }
							: {}),
				},
			]);
		} finally {
			await view.unmount();
		}
	},
);

it.each(["owner", "member"])(
	"opens the workspace task form without a chat credit warning for a %s",
	async (role) => {
		api.reads["userSettings.getContext"] = {
			authority: {
				role,
				permissions: role === "owner" ? ["billing:manage"] : [],
			},
			panelAccess: { myCredits: true },
		};
		api.reads["billing.getMyCredits"] = { organizationTooLow: true };
		const view = await mount(
			<NewTaskDialog
				workspace={{
					id: "workspace",
					projects: [{ id: "project", name: "Project" }],
				}}
				onClose={() => {}}
			/>,
		);
		try {
			const dialog = document.querySelector('[role="dialog"]');
			expect(dialog?.textContent).toContain("What needs doing?");
			expect(dialog?.textContent).not.toContain("A reply may not start.");
			expect(dialog?.querySelector("[data-credits-low]")).toBeNull();
			expect(mutations("billing.getMyCredits")).toEqual([]);
		} finally {
			await view.unmount();
		}
	},
);

it("shows low-credit task guidance only while the proposal is assigned to a cloud tedi", async () => {
	const itemId = "44444444-4444-4444-8444-444444444444";
	let item = {
		id: itemId,
		orgId: "org",
		title: "Review the draft",
		disposition: "proposed",
		workKind: "other",
		priority: "normal",
		version: 1,
		executorType: "human",
		executorId: "human",
		createdAt: "2026-12-01T00:00:00Z",
		requiredCapabilities: [],
		requiredAuthorities: [],
	};
	api.reads["userSettings.getContext"] = {
		organization: { id: "org" },
		authority: {
			authType: "user",
			role: "owner",
			permissions: ["billing:manage"],
		},
		panelAccess: { myCredits: true },
	};
	api.reads["billing.getMyCredits"] = { organizationTooLow: true };
	api.reads["workItems.getById"] = () => ({ workItem: item, comments: [] });
	api.reads["workItems.getReadiness"] = { reasons: [] };
	api.reads["workItems.getProposalVerdict"] = null;
	api.reads["workItems.matchRules"] = { rules: [] };
	api.reads["externalAgentIdentity.listPrincipals"] = [];
	api.reads["workItems.updateSpecification"] = ({
		executorReference,
	}: {
		executorReference: { type: string; id: string };
	}) => {
		item = {
			...item,
			version: item.version + 1,
			executorType: executorReference.type,
			executorId: executorReference.id,
		};
		return item;
	};

	const view = await mount(<WorkItemPage itemId={itemId} tab="overview" />);
	const notice = () => view.host.querySelector("[data-credits-low]");
	const choose = async (label: string) => {
		await act(async () =>
			view.host
				.querySelector<HTMLButtonElement>(
					'[aria-label="Who should do this task?"]',
				)!
				.click(),
		);
		const option = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((candidate) => candidate.textContent === label);
		expect(option).toBeDefined();
		await act(async () => option!.click());
		await settle();
	};
	try {
		expect(notice()).toBeNull();
		await choose("Tedi");
		expect(mutations("workItems.updateSpecification")).toEqual([
			{
				id: itemId,
				expectedWorkItemVersion: 1,
				executorReference: { type: "tedi", id: "tedi" },
			},
		]);
		expect(notice()?.textContent).toContain(
			"The tedi may not be able to start this task.",
		);
		expect(notice()?.textContent).toContain("Buy credits");
		expect(notice()?.textContent).not.toContain(
			"Use Claude Code on your computer",
		);
		await view.submit("Show optional coding apps");
		await choose("Claude Code");
		expect(notice()).toBeNull();
		expect(item.executorType).toBe("external_agent");
	} finally {
		await view.unmount();
	}
});

it.each([false, true])(
	"posts a local task for Me and marks it done (acceptance fails first: %s)",
	async (failsFirst) => {
		vi.stubGlobal("__LOCAL_DEMO_ENABLED__", true);
		api.reads["userProfile.getMine"] = { id: "me" };
		const task = {
			id: "local-task",
			title: "Check the delivery date",
			version: 1,
			executorType: "human",
			accountableOwnerType: "user",
			accountableOwnerId: "me",
			disposition: "proposed",
		};
		let posted = false;
		api.reads["workItems.list"] = () => ({ data: posted ? [task] : [] });
		api.reads["workItems.create"] = () => {
			posted = true;
			return task;
		};
		api.reads["workItems.accept"] = () => {
			if (failsFirst && mutations("workItems.accept").length === 1)
				return new Error("Acceptance unavailable");
			task.disposition = "accepted";
			return task;
		};
		api.reads["workItems.complete"] = () => {
			task.disposition = "completed";
			return task;
		};
		const view = await mount(
			<WorkDispatchApp
				config={{
					version: 1,
					projectId: "local-folder",
					choices: [{ executor: "human", label: "Me" }],
				}}
			/>,
		);
		try {
			expect(view.host.textContent).toContain("Tasks for Me are ready");
			expect(view.host.textContent).not.toMatch(/Tedi|coding app/);
			await view.type("Task", task.title);
			await view.submit("Post task");
			expect(mutations("workItems.accept")).toHaveLength(1);
			if (failsFirst) {
				expect(view.host.textContent).toContain("Task posted, but");
				await view.submit("Add to my list");
			}
			expect(mutations("workItems.create")).toHaveLength(1);
			expect(view.host.querySelector("section")?.textContent).toContain(
				"To do",
			);
			await view.submit("Mark done");
			expect(mutations("workItems.complete")).toEqual([{ id: task.id }]);
			const row = view.host.querySelector("section")?.textContent;
			expect(row).toContain("Done");
			expect(row).not.toContain("Mark done");
		} finally {
			await view.unmount();
		}
	},
);

it("reports the archived project when undoing from Earlier imports", async () => {
	const importId = "older-import";
	api.reads["workItems.listTaskImports"] = {
		imports: [
			{
				importId,
				name: "Board.csv",
				total: 2,
				open: 2,
				createdAt: "2026-12-27T00:00:00Z",
			},
		],
	};
	api.reads["workItems.undoTaskImport"] = () => {
		api.reads["workItems.listTaskImports"] = { imports: [] };
		return { undone: 2, remaining: 0, kept: 0, archivedProjectName: "Board" };
	};
	const view = await mount(<TaskImportDialog onClose={() => {}} />);
	try {
		const earlier = document.querySelector('[aria-label="Earlier imports"]')!;
		await act(async () =>
			earlier
				.querySelector<HTMLButtonElement>('[aria-label="Undo Board"]')!
				.click(),
		);
		await act(async () => earlier.querySelector("button")!.click());
		await settle();
		expect(mutations("workItems.undoTaskImport")).toEqual([{ importId }]);
		expect(earlier.textContent).toContain(
			"2 tasks taken back. Project “Board” was archived.",
		);
	} finally {
		await view.unmount();
	}
});

it("prefills a Doc task and files it in the linked project only on confirmation", async () => {
	api.reads["userSettings.getContext"] = {
		authority: { role: "member", permissions: [] },
	};
	api.reads["osWorkspaces.work.listProjects"] = {
		items: [{ projectId: "launch-project" }],
	};
	api.reads["projects.list"] = {
		data: [{ id: "launch-project", name: "Launch" }],
		pagination: { hasMore: false },
	};
	api.reads["workItems.create"] = { id: "new-task", disposition: "proposed" };
	const view = await mount(
		<DocTaskDialog
			workspaceId="workspace"
			outputId="launch-plan"
			draft={{ title: "Order packaging" }}
			onClose={() => {}}
		/>,
	);
	try {
		const dialog = document.querySelector('[role="dialog"]')!;
		expect(
			dialog.querySelector<HTMLInputElement>('input[maxlength="500"]')?.value,
		).toBe("Order packaging");
		expect(dialog.querySelector("textarea")?.value).toBe("");
		expect(dialog.textContent).toContain("Project: Launch");
		expect(mutations("workItems.create")).toEqual([]);
		await act(async () => dialog.querySelector("form")!.requestSubmit());
		await settle();
		expect(mutations("workItems.create")).toEqual([
			{
				title: "Order packaging",
				description: "Source: [Open the document](/outputs/launch-plan)",
				idempotencyKey: expect.any(String),
				sourceDocumentId: "launch-plan",
				projectId: "launch-project",
			},
		]);
		expect(mutations("osWorkspaces.work.attachProject")).toEqual([]);
	} finally {
		await view.unmount();
	}
});

it("keeps the document's owner name when a task is filed without an assignee", async () => {
	api.reads["userSettings.getContext"] = { authority: { role: "member" } };
	api.reads["osWorkspaces.work.listProjects"] = { items: [] };
	api.reads["workItems.importTasks"] = {
		accepted: false,
		results: [{ status: "added" }],
	};
	const view = await mount(
		<DocTaskDialog
			workspaceId="workspace"
			outputId="meeting"
			draft={{ rows: [{ title: "Confirm receipt", owner: "Alex" }] }}
			onClose={() => {}}
		/>,
	);
	try {
		const form = document.querySelector('[role="dialog"] form')!;
		await act(async () => (form as HTMLFormElement).requestSubmit());
		await settle();
		expect(mutations("workItems.importTasks")).toMatchObject([
			{
				sourceDocumentId: "meeting",
				tasks: [
					{
						title: "Confirm receipt",
						ownerId: null,
						description: "Owner named in the document: Alex",
					},
				],
			},
		]);
	} finally {
		await view.unmount();
	}
});

it("distinguishes proposed, accepted and completed follow-ups in a document", async () => {
	api.reads["workItems.list"] = {
		data: [
			{ id: "draft", title: "Check courier quotes", disposition: "proposed" },
			{ id: "open", title: "Book the room", disposition: "accepted" },
			{ id: "done", title: "Send the agenda", disposition: "completed" },
		].map((task) => ({ ...task, accountableOwnerId: null })),
		pagination: { hasMore: false },
	};
	const view = await mount(
		<DocumentSourceTasks outputId="meeting" open onClose={() => {}} />,
	);
	try {
		const rows = [...document.querySelectorAll('[role="dialog"] li')];
		expect(rows.map((row) => row.textContent)).toEqual([
			expect.stringMatching(/Check courier quotes.*Proposed/),
			expect.stringMatching(/Book the room.*Accepted/),
			expect.stringMatching(/Send the agenda.*Completed/),
		]);
	} finally {
		await view.unmount();
	}
});

it.each(["member", "admin"])(
	"shows the trial stop on Overview and Runs for a trial %s, with figures from the run only for billing managers",
	async (role) => {
		const itemId = "44444444-4444-4444-8444-444444444444";
		const admin = role === "admin";
		api.reads["userSettings.getContext"] = {
			organization: { id: "org" },
			authority: {
				role,
				permissions: admin ? ["billing:manage", "tedis:update"] : [],
			},
			panelAccess: { myCredits: true },
		};
		const periodEnd = "2027-01-08T00:00:00Z";
		api.reads["billing.getOverview"] = {
			account: { status: "trial", periodEnd },
			credits: { includedCredits: 1200 },
		};
		api.reads["billing.getMyCredits"] = {
			accountStatus: "trial",
			periodEnd,
			usedCredits: 1200,
		};
		api.reads["workItems.getById"] = {
			workItem: {
				id: itemId,
				title: "Review the draft",
				disposition: "accepted",
				workKind: "other",
				priority: "normal",
				createdAt: "2026-12-27T00:00:00Z",
				version: 1,
				requiredCapabilities: [],
				requiredAuthorities: [],
				metadata: {},
				executorType: "tedi",
				executorId: "assigned",
			},
			comments: [],
		};
		api.reads["workItems.getReadiness"] = { ready: true, reasons: [] };
		api.reads["workItems.getProposalVerdict"] = null;
		api.reads["externalAgentIdentity.listPrincipals"] = [];
		api.reads["workItems.matchRules"] = { rules: [] };
		api.reads["workItems.listAttempts"] = {
			data: [
				{
					id: "run",
					attemptNumber: 1,
					executorType: "tedi",
					executorId: "assigned",
					runtimeState: "failed",
					outcome: "failed",
					metadata: { childRunId: "trial-run" },
					summary:
						"Failed: delegation_failed\n\nToo few credits (monthly_credit_limit_reached). Only 23 credits remain. Open /admin/billing. Credits and caps renew on January 8.",
				},
			],
			nextCursor: null,
		};
		api.reads["kernelRuntime.readChildRunEvidence"] = {
			evidence: {
				preview:
					"Inference blocked by billing policy: monthly_credit_limit_reached",
				events: [
					{
						kind: "run.failed",
						payload: {
							error:
								"Inference blocked by billing policy: monthly_credit_limit_reached — Only 18.5 credits are left, and this needs at least 24. Trial credits do not renew.",
						},
					},
				],
			},
		};
		const chat = await mount(
			<HomeChildRunsPanel
				tree={{
					organizationId: "org",
					conversationId: "chat",
					nodes: [
						{
							id: "trial-run",
							conversationId: "chat",
							homeRunId: "parent",
							parentRunId: null,
							childRunId: "trial-run",
							delegatedTediId: "assigned",
							label: "Assistant",
							depth: 0,
							children: [],
							updatedAt: null,
							active: false,
							status: "failed",
							metadata: {
								workItemId: itemId,
								preview:
									"Inference blocked by billing policy: monthly_credit_limit_reached",
							},
						},
					],
				}}
				tediNames={{}}
				onRetry={vi.fn()}
			/>,
		);
		try {
			expect(chat.host.textContent).toMatch(/trial credits do not renew/i);
			expect(
				chat.host.textContent?.includes("24 Tedix credits and 18.5 are left"),
			).toBe(admin);
			expect(chat.host.textContent).not.toMatch(
				/try again|monthly credit limit/i,
			);
			expect(
				chat.host.querySelector(`a[href="/work/items/${itemId}"]`),
			).not.toBeNull();
		} finally {
			await chat.unmount();
		}
		const run = api.reads["workItems.listAttempts"] as { data: object[] };
		api.reads["workItems.listAttempts"] = {
			data: [
				{
					...run.data[0],
					summary:
						"Failed: delegation_failed\n\nReason: Paused. (entitlement_period_inactive) See Billing.",
				},
			],
			nextCursor: null,
		};
		const ended = await mount(<WorkItemPage itemId={itemId} tab="overview" />);
		const plan = ended.host.querySelector('[aria-label="Task status"]')!;
		expect(plan.textContent).toContain("trial or billing period has ended");
		expect(
			[...plan.querySelectorAll("a")].map((a) => a.getAttribute("href")),
		).toEqual([
			admin ? "/admin/billing?tab=plan" : "/team?tab=members&role=owner",
		]);
		await ended.unmount();
		api.reads["workItems.listAttempts"] = run;
		api.reads["workItems.listAttempts"] = {
			data: [
				{ ...run.data[0], id: "newest", attemptNumber: 2 },
				{ ...run.data[0], id: "earlier" },
			],
			nextCursor: null,
		};
		api.reads["workItems.listAttemptSteps"] = ({
			attemptId = "newest",
		}: {
			attemptId?: string;
		}) => ({ attemptId, live: false, steps: [], messages: [] });
		const runs = await mount(<WorkItemPage itemId={itemId} tab="runs" />);
		try {
			const shown = () => runs.host.querySelector('[aria-label="Run"]')!;
			const retry = () =>
				[...shown().querySelectorAll("button")].filter(
					(button) => button.textContent === "Try again",
				);
			expect(shown().textContent).toMatch(/trial credits do not renew/i);
			expect(
				shown().textContent?.includes("24 Tedix credits and 18.5 are left"),
			).toBe(admin);
			expect(runs.host.textContent).not.toMatch(
				/delegation_failed|monthly_credit_limit_reached/,
			);
			expect(retry()).toHaveLength(admin ? 1 : 0);
			await act(async () =>
				runs.host
					.querySelector<HTMLElement>('[aria-label="Earlier runs"]')!
					.click(),
			);
			await act(async () =>
				[...document.querySelectorAll<HTMLElement>('[role="option"]')]
					.find((option) => option.textContent?.startsWith("Run 1"))!
					.click(),
			);
			await settle();
			expect(mutations("workItems.listAttemptSteps")).toContainEqual(
				expect.objectContaining({ attemptId: "earlier" }),
			);
			expect(shown().textContent).toMatch(/trial credits do not renew/i);
			expect(retry()).toEqual([]);
		} finally {
			await runs.unmount();
		}
		api.reads["workItems.listAttempts"] = run;
		const view = await mount(<WorkItemPage itemId={itemId} tab="overview" />);
		try {
			const status = view.host.querySelector('[aria-label="Task status"]')!;
			expect(status.textContent).toMatch(
				/trial credits do not renew(; the trial ends on January 8)?\./i,
			);
			expect(
				status.textContent?.includes("24 Tedix credits and 18.5 are left"),
			).toBe(admin);
			expect(view.host.textContent).not.toMatch(
				/delegation_failed|monthly_credit_limit_reached|23 credits|\/admin\/billing|Credits and caps renew|Ready for someone to pick up/,
			);
			expect(
				[...status.querySelectorAll("a")].map((a) => a.getAttribute("href")),
			).toEqual(
				admin
					? [
							"/admin/billing?tab=credit-packs",
							"/admin/billing?tab=plan",
							"/account/settings/models?add=key",
						]
					: ["/team?tab=members&role=owner"],
			);
			if (admin) {
				api.reads["kernelRuntime.retryDelegation"] = {
					run: { status: "failed" },
					childRunId: "retry-1",
					retryCount: 1,
				};
				await view.submit("Try again");
				expect(status.textContent).toContain("Restart not confirmed");
				expect(status.textContent).not.toContain("Task restarted");

				// The next refresh replaces the credit stop with the saved failed recovery attempt.
				api.reads["workItems.listAttempts"] = {
					data: [
						{
							id: "retry-2",
							attemptNumber: 3,
							executorType: "tedi",
							runtimeState: "failed",
							outcome: "failed",
							// The shape settlement stores and listAttempts returns.
							summary:
								"Failed: Delegation recovery dispatch failed\n\nDelegation recovery dispatch failed",
							metadata: {
								failureReason: "Delegation recovery dispatch failed",
							},
						},
					],
					nextCursor: null,
				};
				await view.submit("Try again");
				expect(status.textContent).not.toContain("Trial credits");
				expect(status.textContent).toContain("Restart not confirmed");

				api.reads["kernelRuntime.retryDelegation"] = {
					run: {
						status: "queued",
						childRunId: "retry-3",
						metadata: { childRunLatestEventKind: "run.started" },
					},
					childRunId: "retry-3",
					retryCount: 3,
				};
				await view.submit("Try again");
				expect(status.textContent).toContain("Task restarted");
				expect(mutations("kernelRuntime.retryDelegation")).toEqual([
					{ workItemId: itemId },
					{ workItemId: itemId },
					{ workItemId: itemId },
				]);
			} else {
				expect(status.textContent).toContain("Ask an organization owner");
				expect(mutations("billing.getOverview")).toEqual([]);
			}
		} finally {
			await view.unmount();
		}
	},
);

it("shows a saved set-aside credit stop and starts the same task again", async () => {
	const itemId = "44444444-4444-4444-8444-444444444444";
	api.reads["userSettings.getContext"] = {
		organization: { id: "org" },
		authority: {
			role: "admin",
			permissions: ["billing:manage", "tedis:update"],
		},
	};
	api.reads["workItems.getById"] = {
		workItem: {
			id: itemId,
			title: "Review the draft",
			disposition: "accepted",
			workKind: "other",
			priority: "normal",
			createdAt: "2026-12-27T00:00:00Z",
			version: 1,
			requiredCapabilities: [],
			requiredAuthorities: [],
			executorType: "tedi",
			executorId: "assigned",
			metadata: {},
		},
		comments: [],
	};
	api.reads["workItems.getReadiness"] = { ready: true, reasons: [] };
	api.reads["externalAgentIdentity.listPrincipals"] = [];
	api.reads["workItems.getProposalVerdict"] = null;
	api.reads["workItems.matchRules"] = { rules: [] };
	const summary =
		"Failed: delegation_failed\n\nCredits unavailable (credits_set_aside).";
	api.reads["workItems.listAttempts"] = {
		data: [
			{
				id: "run",
				attemptNumber: 1,
				executorType: "tedi",
				executorId: "assigned",
				runtimeState: "failed",
				outcome: "failed",
				summary,
			},
		],
		nextCursor: null,
	};
	api.reads["workItems.listAttemptSteps"] = {
		attemptId: "run",
		live: false,
		steps: [
			{
				seq: 0,
				kind: "error",
				at: Date.parse("2026-12-27T00:01:00Z"),
				text: summary,
			},
		],
		messages: [],
	};
	const runs = await mount(<WorkItemPage itemId={itemId} tab="runs" />);
	try {
		expect(runs.host.textContent).toContain(
			"credits were set aside for other runs",
		);
		expect(runs.host.textContent).not.toMatch(
			/delegation_failed|credits_set_aside/,
		);
	} finally {
		await runs.unmount();
	}
	api.reads["workItems.getReadiness"] = {
		ready: false,
		state: "dependencies_blocked",
		reasons: [
			{ code: "dependencies_blocked", detail: "Waiting for its children" },
		],
	};
	const waiting = await mount(<WorkItemPage itemId={itemId} tab="overview" />);
	try {
		const status = waiting.host.querySelector('[aria-label="Task status"]')!;
		expect(status.textContent).toContain(
			"credits were set aside for other runs",
		);
		expect(status.textContent).toContain(
			"Waiting for its smaller tasks to finish.",
		);
		expect(status.querySelector("button")).toBeNull();
	} finally {
		await waiting.unmount();
	}
	api.reads["workItems.getReadiness"] = { ready: true, reasons: [] };
	api.reads["kernelRuntime.retryDelegation"] = {
		run: {
			status: "queued",
			childRunId: "next-child",
			metadata: { childRunLatestEventKind: "run.started" },
		},
		childRunId: "next-child",
		retryCount: 1,
	};
	const overview = await mount(<WorkItemPage itemId={itemId} tab="overview" />);
	try {
		const status = overview.host.querySelector('[aria-label="Task status"]')!;
		expect(status.textContent).toContain(
			"credits were set aside for other runs",
		);
		expect(status.textContent).not.toMatch(
			/delegation_failed|credits_set_aside|Trial credits/,
		);
		await overview.submit("Start again");
		expect(mutations("kernelRuntime.retryDelegation")).toEqual([
			{ workItemId: itemId },
		]);
		expect(status.textContent).toContain("Task restarted");
	} finally {
		await overview.unmount();
	}
});

it("keeps the latest run and next step when the Runs ledger pages back in time", async () => {
	const itemId = "44444444-4444-4444-8444-444444444444";
	const at = "2026-12-01T00:00:00Z";
	api.reads["workItems.getById"] = {
		workItem: {
			id: itemId,
			title: "Work with several runs",
			disposition: "accepted",
			workKind: "coding",
			priority: "normal",
			createdAt: at,
		},
		canComplete: false,
		comments: [],
	};
	const newest = {
		id: "run-51",
		attemptNumber: 51,
		runtimeState: "settled",
		outcome: "landed_unverified",
	};
	const older = {
		id: "run-1",
		attemptNumber: 1,
		runtimeState: "settled",
		outcome: "failed",
	};
	api.reads["workItems.listAttempts"] = ({ cursor }: { cursor?: unknown }) =>
		cursor
			? { data: [older], nextCursor: null }
			: { data: [newest], nextCursor: { at, id: newest.id } };

	const { host, unmount } = await mount(
		<WorkItemPage itemId={itemId} tab="runs" />,
	);
	const summary = () =>
		host.querySelector('[aria-label="Task summary"]')?.textContent;

	try {
		expect(summary()).toContain("Run 51");
		expect(summary()).toContain("Check that the change works in the live app");

		await act(async () =>
			host
				.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!
				.click(),
		);
		await settle();

		expect(host.querySelector("#attempt-run-1")).not.toBeNull();
		expect(host.querySelector("#attempt-run-51")).toBeNull();
		expect(summary()).toContain("Run 51");
		expect(summary()).toContain("Check that the change works in the live app");
	} finally {
		await unmount();
	}
});

it("shows the 101st project Work Item on the next page and can return", async () => {
	const projectId = "44444444-4444-4444-8444-444444444444";
	api.reads["projects.get"] = {
		id: projectId,
		name: "Pagination project",
		status: "active",
		targetDate: null,
		metadata: { showTodayTotals: false },
	};
	api.reads["projects.getRollup"] = { total: 101, byDisposition: {} };
	api.reads["projects.listHealthJudgments"] = [];
	api.reads["userSettings.getContext"] = { authority: { role: "member" } };
	const items = Array.from({ length: 101 }, (_, index) => ({
		id: `item-${index + 1}`,
		title: `Outcome ${index + 1}`,
		disposition: "accepted",
		workKind: "coding",
		createdAt: "2026-12-01T00:00:00Z",
	}));
	api.reads["workItems.list"] = ({
		limit,
		offset = 0,
	}: {
		limit: number;
		offset?: number;
	}) => ({
		data: items.slice(offset, offset + limit),
		pagination: {
			limit,
			offset,
			total: items.length,
			hasMore: offset + limit < items.length,
		},
	});

	const { host, unmount } = await mount(
		<WorkProjectGoalsPage projectId={projectId} />,
	);
	const itemLink = (number: number) =>
		host.querySelector(`a[href="/work/items/item-${number}"]`);
	const pageButton = (label: string) =>
		host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

	try {
		expect(itemLink(100)).not.toBeNull();
		expect(itemLink(101)).toBeNull();

		await act(async () => pageButton("Next page")!.click());
		await settle();
		expect(itemLink(100)).toBeNull();
		expect(itemLink(101)).not.toBeNull();
		expect(pageButton("Next page")?.disabled).toBe(true);

		await act(async () => pageButton("Previous page")!.click());
		await settle();
		expect(itemLink(100)).not.toBeNull();
		expect(itemLink(101)).toBeNull();
	} finally {
		await unmount();
	}
});

it.each([false, true])(
	"gates private panel reads before calling the API (access=%s)",
	async (access) => {
		api.reads["userSettings.getContext"] = {
			authority: { permissions: ["tedis:read"] },
			panelAccess: { myCredits: access, agentSessions: access },
		};
		api.reads["workAgentSessions.list"] = { sessions: [], counts: {} };
		api.reads["workAgentSessions.listOperations"] = { rows: [] };
		api.reads["billing.getMyCredits"] = {
			accountStatus: "active",
			periodStart: "2026-12-01",
			periodEnd: "2027-01-01",
			capCredits: null,
			usedCredits: 120,
			remainingCredits: null,
		};
		const { host, unmount } = await mount(
			<>
				<AgentsApp config={{ version: 1 }} />
				<OfficeApp />
				<CreditAllowanceApp />
				<ChatUsageWithSettlement />
			</>,
		);
		try {
			for (const procedure of [
				"billing.getMyCredits",
				"workAgentSessions.list",
				"workAgentSessions.listRequests",
			]) {
				expect(
					api.calls.some((call) => call.path === procedure),
					procedure,
				).toBe(access);
			}
			if (access) {
				expect(host.textContent).toContain("120 credits used, no monthly cap");
			} else {
				expect(host.textContent).toContain(
					"Agent sessions are unavailable for this account.",
				);
				expect(host.textContent).toContain(
					"Session requests are unavailable for this account.",
				);
				expect(host.textContent).toContain(
					"Credits are unavailable for this account.",
				);
			}
			const initialCreditReads = mutations("billing.getMyCredits").length;
			await act(async () => {
				[...host.querySelectorAll("button")]
					.find((button) => button.textContent === "Settle chat run")!
					.click();
			});
			await settle();
			expect(mutations("billing.getMyCredits")).toHaveLength(
				initialCreditReads + (access ? 1 : 0),
			);
		} finally {
			await unmount();
		}
	},
);

it("offers Retry, not a denial, when Sessions access cannot be checked", async () => {
	api.reads["userSettings.getContext"] = new Error("context read failed");
	const { host, unmount } = await mount(<AgentsApp config={{ version: 1 }} />);
	try {
		expect(host.textContent).not.toContain("unavailable for this account");
		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		api.reads["userSettings.getContext"] = {
			panelAccess: { agentSessions: false },
		};
		await act(async () => retry?.click());
		await settle();
		expect(host.textContent).toContain(
			"Agent sessions are unavailable for this account.",
		);
	} finally {
		await unmount();
	}
});

it("shows the same truncated request count in the Office summary and Today tile", async () => {
	const since = "2026-12-17T00:00:00.000Z";
	const page = {
		hasMore: true,
		data: Array.from({ length: 50 }, () => ({
			request: {
				requestedAt: since,
				metadata: { schema: "tedix.decision-capture.v1" },
			},
		})),
	};
	const pending = Promise.withResolvers<typeof page>();
	api.reads["workInteractions.listInbox"] = (input: { states?: string[] }) =>
		input.states ? { data: [] } : pending.promise;
	const { host, unmount } = await mount(
		<>
			<p>
				<OfficeSummary since={since} />
			</p>
			<TodayTiles since={since} />
		</>,
	);
	try {
		const summary = host.querySelector("p");
		expect(
			summary?.querySelector('[role="status"][aria-busy="true"]'),
		).not.toBeNull();
		await act(async () => pending.resolve(page));
		await settle();
		expect(summary?.textContent).toContain("of today's 50+ requests");
		expect(host.querySelector('[aria-label="Today"]')?.textContent).toContain(
			"50+",
		);
	} finally {
		await unmount();
	}
});

it("names the 101st project in the filed request receipt", async () => {
	api.reads["userSettings.getContext"] = {
		authority: { permissions: ["tedis:read"] },
		panelAccess: { agentSessions: true },
	};
	const projects = Array.from({ length: 101 }, (_, index) => ({
		id: `44444444-4444-4444-8444-${String(index + 1).padStart(12, "0")}`,
		name: `Project ${index + 1}`,
	}));
	const destination = projects[100]!;
	api.reads["projects.list"] = ({
		ids,
		limit,
	}: {
		ids?: string[];
		limit?: number;
	}) => ({
		data: ids
			? projects.filter(({ id }) => ids.includes(id))
			: projects.slice(0, limit),
		pagination: { total: projects.length },
	});
	const request = {
		id: "55555555-5555-4555-8555-555555555555",
		harness: "codex",
		sessionKey: "test-session",
		repository: null,
		kind: "request",
		text: "File this request",
		status: "open",
		evidence: null,
		sourceAt: "2026-12-01T00:00:00Z",
		statusChangedAt: "2026-12-01T00:00:00Z",
	};
	api.reads["workAgentSessions.listOperations"] = { rows: [] };
	api.reads["workAgentSessions.listRequests"] = { data: [request] };
	api.reads["workAgentSessions.classifyRequests"] = () => {
		api.reads["workAgentSessions.listRequests"] = {
			data: [{ ...request, projectId: destination.id }],
		};
		return { pass: { state: "processed", pending: 0 } };
	};

	const { host, submit, unmount } = await mount(<OfficeApp />);
	try {
		await submit("Sort these for me");
		expect(
			host.querySelector(`[data-filed-request="${request.id}"]`)?.textContent,
		).toContain("Filed to Project 101");
	} finally {
		await unmount();
	}
});

it("renders Office activity timeline rows from hooks, replies, and Work newest first", async () => {
	const workItemId = "44444444-4444-4444-8444-444444444444";
	const attemptId = "55555555-5555-4555-8555-555555555555";
	const session = {
		host: "codex",
		sessionKey: "test-session",
		workItemId,
	} as const;
	api.reads["workAgentSessions.listOperations"] = {
		observedAt: "2026-12-20T12:00:00Z",
		retainedSince: "2026-12-19T12:00:00Z",
		nextBefore: null,
		rows: [
			{
				...session,
				id: "11111111-1111-4111-8111-111111111111",
				at: "2026-12-20T11:58:00Z",
				source: "hook",
				occurrences: 3,
				trigger: "Stop",
				outcome: "observed",
				reason: "reported",
				reporterVersion: "1.2.3",
			},
		],
		canonical: [
			{
				...session,
				id: "reply:1",
				at: "2026-12-20T11:57:00Z",
				source: "reply",
				stage: "saved",
				attemptId: null,
				requestId: null,
				resultRecorded: false,
			},
			{
				...session,
				id: "work:1",
				at: "2026-12-20 11:59:00",
				source: "work",
				stage: "attempt_succeeded",
				attemptId,
				requestId: null,
				resultRecorded: false,
			},
		],
	} satisfies output<typeof ListOfficeActivityResultSchema>;

	const { host, unmount } = await mount(<OfficeActivityTimeline />);
	try {
		const rows = [...host.querySelectorAll("li")];
		expect(rows.map((row) => row.querySelector("time")?.dateTime)).toEqual([
			"2026-12-20 11:59:00",
			"2026-12-20T11:58:00Z",
			"2026-12-20T11:57:00Z",
		]);
		expect(
			rows[0]?.querySelector(
				`a[href="/work/items/${workItemId}#attempt-${attemptId}"]`,
			),
		).not.toBeNull();
		expect(rows[1]?.textContent).toContain("3 matching reports combined");
		expect(rows[2]?.textContent).toContain(
			"Reply saved; delivery is unconfirmed",
		);
	} finally {
		await unmount();
	}
});

it("retries each failed Office read from its own error", async () => {
	api.reads["userSettings.getContext"] = {
		authority: { permissions: ["tedis:read"] },
		panelAccess: { agentSessions: true },
	};
	const reads = [
		["request activity", "workInteractions.listInbox", { data: [] }],
		[
			"capture health",
			"agentTurnTriage.getCaptureHealth",
			{ turns: 2, drafts: 0, lessons: 0 },
		],
		["sessions", "workAgentSessions.list", { sessions: [] }],
		["tedis", "tedis.list", { data: [] }],
		["your requests", "workAgentSessions.listRequests", { data: [] }],
		["leaderboard", "agentTurnTriage.getReplyDraftLeaderboard", { tedis: [] }],
		["Office activity", "workAgentSessions.listOperations", { rows: [] }],
	] as const;
	for (const [resource, path] of reads) {
		const error = new Error(`${resource} read failed`);
		api.reads[path] =
			resource === "request activity"
				? (input: { states?: string[] }) =>
						input.states ? { data: [] } : error
				: error;
	}

	const { host, unmount } = await mount(<OfficeApp />);
	const failure = (resource: string) =>
		[...host.querySelectorAll('[role="alert"]')].find((alert) =>
			alert.textContent?.startsWith(`Couldn't load ${resource} —`),
		);
	const officePaths = new Set<string>(reads.map(([, path]) => path));
	try {
		for (const [resource, path, data] of reads) {
			const button = failure(resource)?.parentElement?.querySelector("button");
			expect(button?.textContent, resource).toBe("Try again");
			api.reads[path] = data;
			const before = api.calls.length;
			await act(async () => button?.click());
			await settle();
			expect(
				api.calls
					.slice(before)
					.map((call) => call.path)
					.filter((calledPath) => officePaths.has(calledPath)),
				resource,
			).toEqual([path]);
			expect(failure(resource), resource).toBeUndefined();
		}
	} finally {
		await unmount();
	}
});

/** The approvals inbox lists only what this account may decide. */
const asApprover = () => {
	api.reads["userSettings.getContext"] = {
		authority: { role: "owner", permissions: ["os:approve"] },
	};
};

describe("Usage budgets", () => {
	const addButton = (host: HTMLElement) =>
		[...host.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent?.trim() === "Add a budget",
		);

	it("disables Add a budget for a member and says why", async () => {
		api.reads["userSettings.getContext"] = {
			authority: { role: "member", permissions: [] },
		};
		const page = await mount(<UsageBudgets />);
		const button = addButton(page.host);
		expect(button?.disabled).toBe(true);
		const reason = page.host.querySelector("#usage-budgets-owner-only");
		expect(reason?.textContent).toContain("Only owners and admins");
		expect(button?.getAttribute("aria-describedby")).toBe(reason?.id);
		await page.unmount();
	});

	it("edits a turned-off credit budget and turns it back on", async () => {
		viewport(true);
		asApprover();
		api.reads["workItems.listBudgetEnvelopes"] = {
			data: [
				{
					envelope: {
						id: "33333333-3333-4333-8333-333333333333",
						scopeType: "project",
						scopeId: "44444444-4444-4444-8444-444444444444",
						currency: "credits",
						mode: "alert",
						enabled: false,
						limitMicros: 500_000_000,
						reservationMicros: 0,
						version: 7,
					},
					committedMicros: 0,
					availableMicros: 500_000_000,
				},
			],
			nextCursor: null,
		};
		const page = await mount(<UsageBudgets />);
		expect(addButton(page.host)?.disabled).toBe(false);
		expect(page.host.textContent).toContain("Off");
		expect(
			page.host.querySelector(
				'a[href="/work/projects/44444444-4444-4444-8444-444444444444"]',
			)?.textContent,
		).toBe("Project name not listed");
		expect(mutations("workItems.listBudgetEnvelopes")[0]).toMatchObject({
			includeDisabled: true,
		});
		const edit = [
			...page.host.querySelectorAll<HTMLButtonElement>("button"),
		].find((button) => button.textContent?.trim() === "Edit")!;
		await act(async () => edit.click());
		await page.type("Spending limit (credits)", "750");
		const toggle = page.host.querySelector<HTMLElement>('[role="switch"]')!;
		await act(async () => toggle.click());
		await page.submit("Save budget");
		expect(mutations("workItems.putBudgetEnvelope")[0]).toMatchObject({
			currency: "credits",
			mode: "alert",
			enabled: true,
			limitMicros: 750_000_000,
			reservationMicros: 0,
			expectedVersion: 7,
		});
	});
});

it("shows both lead-time medians for the installed dashboard scope", async () => {
	const scope = {
		kind: "project",
		projectId: "44444444-4444-4444-8444-444444444444",
	} as const;
	api.reads["workMap.read"] = { items: [], projects: [], objectives: [] };
	api.reads["workItems.getLeadTime"] = {
		thisWeekMs: 7_200_000,
		lastWeekMs: 10_800_000,
	};
	const { host } = await mount(
		<WorkDashboardApp
			config={{ scope, workView: "dashboard", stalledAfterHours: 12 }}
		/>,
	);
	expect(mutations("workItems.getLeadTime")).toEqual([scope]);
	const label = [...host.querySelectorAll(".type-tedix-caption")].find(
		(element) => element.textContent === "Lead time",
	);
	expect(label?.parentElement?.textContent).toContain("2h");
	expect(label?.parentElement?.textContent).toContain("Previous 7 days · 3h");
});

it("keeps the default owner through a failed second page and resolves their name on retry", async () => {
	const { NewWorkStreamForm } = await import("./work-case-forms");
	const { WorkActorOwnerContext } = await import("./work-actor-avatar");
	api.reads["userSettings.getContext"] = { organization: { id: "org" } };
	let fail = true;
	api.reads["members.listMembers"] = ({ offset }: { offset: number }) => {
		if (offset === 100 && fail) return new Error("offline");
		return {
			data:
				offset === 0
					? [
							{
								userId: "first",
								descopeUserId: "first-login",
								name: "First member",
								status: "active",
							},
						]
					: [
							{
								userId: "me",
								descopeUserId: "me-login",
								name: "Later member",
								status: "active",
							},
						],
			pagination: { offset, limit: 100, hasMore: offset === 0 },
		};
	};
	const { host, unmount } = await mount(
		<WorkActorOwnerContext.Provider value="me">
			<NewWorkStreamForm projects={new Map()} onCreated={async () => {}} />
		</WorkActorOwnerContext.Provider>,
	);
	const click = async (label: string) => {
		const button = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === label,
		);
		expect(button?.type).toBe("button");
		act(() => button!.click());
		await settle();
	};
	try {
		await click("Load more owners");
		expect(host.querySelector('[aria-label="Choose owner"]')?.textContent).toBe(
			"You",
		);
		fail = false;
		await click("Retry loading more owners");
		expect(host.querySelector('[aria-label="Choose owner"]')?.textContent).toBe(
			"Later member",
		);
		expect(host.textContent).not.toContain("Load more owners");
	} finally {
		await unmount();
	}
});
