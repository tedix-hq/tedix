/**
 * Work operation pages, mounted: each page's composition (width, sections,
 * one form, responsive form surfaces) and its schema-backed mutation forms.
 * Reads resolve from a fake API keyed by procedure path.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	workItemAttemptsQueryOptions,
	workItemDetailQueryOptions,
} from "@/lib/os-query-options";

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
				return Promise.resolve(
					key in api.reads
						? api.reads[key]
						: { data: [], nextCursor: null, pagination: { total: 0 } },
				);
			},
			{
				get: (_target, name) =>
					typeof name === "string" ? client([...path, name]) : undefined,
			},
		);
	return { osApi: client([]) };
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

const { WorkCasesPage } = await import("./work-cases-pages");
const { WorkActorOwnerContext } = await import("./work-actor-avatar");
const { WorkCasePage } = await import("./work-cases-pages");
const { WorkApprovalsPage } = await import("./work-approvals-page");
const { WorkInteractionsPage, WorkInteractionPage } =
	await import("./work-interactions-pages");
type WorkQuestionsView = Parameters<typeof WorkInteractionsPage>[0]["search"];
const { ComputerLimitsPage } = await import("./computer-limits-page");
const { UsageBudgets } = await import("./usage-budgets");
const { WorkItemPage } = await import("./work-factory-pages");
const { Page } = await import("@/components/kumo/page");

/** The questions list as Needs you holds it: the view lives with its parent. */
function Questions() {
	const [search, setSearch] = useState<WorkQuestionsView>({
		view: "inbox",
		state: "all",
	});
	return <WorkInteractionsPage search={search} onSearchChange={setSearch} />;
}

afterEach(() => {
	api.calls.length = 0;
	api.reads = {};
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

const OWNER = "8f14e45f-ceea-4f1b-9b6f-0a4e4d5c0a11";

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
	api.reads["decisionGraph.getContext"] ??= {
		context: { cardId: "", chain: [], duplicates: [], blocksCount: 0 },
		explanation: "No earlier linked decisions.",
	};
	await router.load();
	document.body.append(host);
	await act(async () =>
		createRoot(host).render(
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
	/** Open a name picker by its button label and choose an option by name. */
	const pick = async (triggerLabel: string, optionName: string) => {
		const trigger = host.querySelector<HTMLElement>(
			`[aria-label="${triggerLabel}"]`,
		);
		if (!trigger) throw new Error(`no picker ${triggerLabel}`);
		await act(async () => trigger.click());
		await settle();
		const option = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((candidate) => candidate.textContent?.trim() === optionName);
		if (!option) throw new Error(`no option ${optionName}`);
		await act(async () => option.click());
		await settle();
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
	return { host, client, type, pick, submit };
}

async function settle() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

const pageClass = (width: "lg" | "xl") =>
	new DOMParser().parseFromString(
		renderToStaticMarkup(<Page width={width} />),
		"text/html",
	).body.firstElementChild?.className;
const mutations = (path: string) =>
	api.calls.filter((call) => call.path === path).map((call) => call.input);

it("completes an eligible task only after confirmation and keeps a refusal visible", async () => {
	viewport(false);
	const id = "8f14e45f-ceea-4f1b-9b6f-0a4e4d5c0a12";
	const item = {
		id,
		orgId: OWNER,
		title: "Verify the export",
		disposition: "accepted",
		workKind: "operations",
		priority: "normal",
		accountableOwnerId: null,
		version: 2,
	};
	const detail = { workItem: item, comments: [], canComplete: false };
	api.reads["workItems.getById"] = detail;
	api.reads["workItems.listAttempts"] = { data: [], nextCursor: null };
	api.reads["workItems.listEvents"] = { events: [], nextCursor: null };
	api.reads["workItems.getReadiness"] = {
		workItemId: id,
		state: "ready",
		ready: true,
		reasons: [],
		gates: [],
	};
	api.reads["workItems.getProposalVerdict"] = null;
	api.reads["externalAgentIdentity.listPrincipals"] = [];
	const page = await mount(<WorkItemPage itemId={id} />);
	const status = page.host.querySelector('[aria-label="Work item status"]')!;
	const complete = () =>
		[...status.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Mark complete",
		);
	expect(complete()).toBeUndefined();

	const attemptsKey = workItemAttemptsQueryOptions(id).queryKey;
	await act(async () => {
		page.client.setQueryData<unknown>(attemptsKey, {
			data: [{ runtimeState: "waiting", expiresAt: null }],
			nextCursor: null,
		});
		page.client.setQueryData<unknown>(workItemDetailQueryOptions(id).queryKey, {
			...detail,
			canComplete: true,
		});
	});
	await settle();
	expect(complete()).toBeUndefined();

	await act(async () => {
		page.client.setQueryData(attemptsKey, { data: [], nextCursor: null });
	});
	await settle();
	await page.submit("Mark complete");
	expect(mutations("workItems.complete")).toEqual([]);
	const dialog = document.querySelector('[role="alertdialog"]')!;
	expect(dialog.textContent).toContain("Mark this task complete?");
	const confirm = () =>
		[...dialog.querySelectorAll("button")].find((button) =>
			button.textContent?.trim().startsWith("Mark"),
		)!;
	const request = Promise.withResolvers<unknown>();
	api.reads["workItems.complete"] = request.promise;
	await act(async () => confirm().click());
	await settle();
	expect(confirm().disabled).toBe(true);
	expect(mutations("workItems.complete")).toEqual([{ id }]);
	await act(async () =>
		request.reject(new Error("An Attempt is still active.")),
	);
	await settle();
	expect(dialog.textContent).toContain("A run is still active.");
	expect(status.textContent).toContain("Accepted");

	const completed = { ...item, disposition: "completed", version: 3 };
	api.reads["workItems.complete"] = completed;
	api.reads["workItems.getById"] = { ...detail, workItem: completed };
	await act(async () => confirm().click());
	await settle();
	expect(mutations("workItems.complete")).toEqual([{ id }, { id }]);
	expect(status.textContent).toContain("Completed");
	expect(complete()).toBeUndefined();
});

describe("Work groups", () => {
	const asOwner = (element: ReactNode) => (
		<WorkActorOwnerContext.Provider value={OWNER}>
			{element}
		</WorkActorOwnerContext.Provider>
	);

	it("lists epics first and reveals creation on demand", async () => {
		viewport(false);
		api.reads["workItems.listCases"] = {
			data: [
				{
					id: "case-1",
					title: "Refund backlog",
					kind: "operations",
					stage: "executing",
					accountableOwnerType: "user",
					accountableOwnerId: OWNER,
					targetResolutionAt: null,
				},
			],
			nextCursor: null,
		};
		const page = await mount(asOwner(<WorkCasesPage />));
		const list = page.host.querySelector('section[aria-label="Work groups"]')!;
		const create = [...page.host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "New work group",
		)!;
		expect(create.closest('[data-slot="page-toolbar"]')).not.toBeNull();
		expect(create.getAttribute("aria-expanded")).toBe("false");
		expect(page.host.querySelector("#open-case-form")).toBeNull();
		await act(async () => create.click());
		const form = page.host.querySelector("#open-case-form")!;
		expect(create.getAttribute("aria-expanded")).toBe("true");
		expect(
			form.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		// A tappable mobile list beside the uncompressed desktop table.
		const mobile = page.host.querySelector('ul[aria-label="Work groups"]')!;
		expect(mobile.classList.contains("sm:hidden")).toBe(true);
		expect(mobile.querySelector("[data-mobile-case-row]")).not.toBeNull();
		expect(mobile.querySelector("[data-mobile-case-owner]")).not.toBeNull();
		expect(
			page.host
				.querySelector("table")
				?.closest(".hidden")
				?.classList.contains("sm:block"),
		).toBe(true);
		// Plain stage names, no raw owner ids and no empty due-date column.
		expect(page.host.textContent).toContain("Executing");
		expect(page.host.innerHTML).not.toContain(OWNER);
		expect(page.host.innerHTML).not.toContain(OWNER.slice(0, 8));
		expect(page.host.textContent).not.toContain("Horizon");
		expect(page.host.textContent).not.toContain("Not committed");
		expect(
			[...page.host.querySelectorAll("th")].map((th) => th.textContent),
		).toEqual(["Work group", "Stage", "Owner"]);

		await page.submit("Create");
		expect(mutations("workItems.createCase")).toEqual([]);
		expect(page.host.textContent).toContain("Give the work group a name.");
		await page.type("Name", "  Refund backlog  ");
		await page.submit("Create");
		expect(mutations("workItems.createCase")[0]).toMatchObject({
			title: "Refund backlog",
			accountableOwnerType: "user",
			accountableOwnerId: OWNER,
		});
	});

	it("opens the form on phones and returns them to the list", async () => {
		viewport(true);
		const page = await mount(asOwner(<WorkCasesPage />));
		const create = [...page.host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "New work group",
		)!;
		expect(page.host.querySelector("#open-case-form")).toBeNull();
		await act(async () => create.click());
		expect(page.host.querySelector("#open-case-form")).not.toBeNull();
		await page.type("Name", "Refund backlog");
		await page.submit("Create");
		expect(page.host.querySelector("#open-case-form")).toBeNull();
	});

	it("creates a work group as Other unless a kind such as Deliverable is chosen", async () => {
		const page = await mount(asOwner(<WorkCasesPage />));
		const open = () =>
			[...page.host.querySelectorAll("button")]
				.find((button) => button.textContent?.trim() === "New work group")!
				.click();
		await act(async () => open());
		await page.type("Name", "Supplier audit");
		await page.submit("Create");
		expect(mutations("workItems.createCase")[0]).toMatchObject({
			kind: "other",
		});
		await act(async () => open());
		await page.type("Name", "Invoice export");
		await page.pick("Choose kind", "Deliverable");
		await page.submit("Create");
		expect(mutations("workItems.createCase")[1]).toMatchObject({
			title: "Invoice export",
			kind: "delivery",
		});
	});

	it("shows a due date only when one is set, fully visible on a 390px phone", async () => {
		viewport(true);
		api.reads["workItems.listCases"] = {
			data: [
				{
					id: "case-1",
					title: "Refund backlog",
					kind: "operations",
					stage: "planning",
					accountableOwnerType: "user",
					accountableOwnerId: OWNER,
					targetResolutionAt: "2031-12-30",
				},
				{
					id: "case-2",
					title: "Supplier audit",
					kind: "other",
					stage: "closed",
					accountableOwnerType: "user",
					accountableOwnerId: OWNER,
					targetResolutionAt: null,
				},
			],
			nextCursor: null,
		};
		const page = await mount(<WorkCasesPage />);
		const due = page.host.querySelectorAll("[data-mobile-case-due]");
		expect(due).toHaveLength(1);
		expect(due[0]!.textContent).toBe("Due Dec 30, 2031");
		expect(due[0]!.className).not.toContain("whitespace-nowrap");
		expect(due[0]!.className).not.toContain("truncate");
		expect(due[0]!.className).toContain("tabular-nums");
		// The desktop table keeps an uncompressed Due column once any row has one.
		const cell = [...page.host.querySelectorAll("table td")].find((element) =>
			element.textContent?.includes("Dec 30, 2031"),
		);
		expect(cell).toBeDefined();
		expect(page.host.textContent).not.toContain("Not committed");
	});
});

const runtimeApproval = (id: string) => ({
	id,
	tediId: "example-tedi",
	actionType: "deploy",
	description: `Deploy ${id.replace("approval-", "#")}`,
	createdAt: "2026-10-01T00:00:00.000Z",
	expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
	payload: {},
	review: {
		operatorQuestion: "Ship it?",
		intent: "deploy",
		summary: `Deploy Worker ${id.replace("approval-", "#")}`,
		evidenceRefs: [],
		timeout: { expired: false },
		decisionMode: "approve_or_reject",
	},
});
/** The approvals inbox lists only what this account may decide. */
const asApprover = () => {
	api.reads["userSettings.getContext"] = {
		authority: { role: "owner", permissions: ["os:approve"] },
	};
};

describe("Work approvals", () => {
	it("lists every waiting request as a card with one-tap decisions", async () => {
		viewport(false);
		asApprover();
		api.reads["tediApprovals.list"] = {
			data: Array.from({ length: 26 }, (_, index) =>
				runtimeApproval(`approval-${index}`),
			),
		};
		api.reads["workApprovals.listInbox"] = {
			data: [
				{
					proposal: {
						id: "proposal-1",
						workItemId: "item-1",
						action: "admit",
						authorityKey: "work.admit",
						version: 2,
						expiresAt: "2026-10-01T00:00:00.000Z",
						requestRationale: "Needed for the launch",
						proposal: {},
					},
					effectiveStatus: "pending",
					canDecide: true,
					workItem: { id: "item-1", title: "Verify export" },
				},
			],
			nextCursor: null,
		};
		const page = await mount(<WorkApprovalsPage />);
		const text = page.host.textContent ?? "";
		for (const jargon of [
			"Add to ordered review",
			"Review exact request",
			"Decide for me",
			"of 25 selected",
		])
			expect(text).not.toContain(jargon);
		expect(page.host.querySelectorAll("[data-approval-card]")).toHaveLength(27);
		expect(text).toContain("27 waiting");
		// The request form lives under History, not between the decisions.
		expect(page.host.querySelectorAll("form")).toHaveLength(0);
		const approve = [
			...page.host.querySelectorAll<HTMLButtonElement>("button"),
		].find((button) => button.textContent?.trim() === "Approve")!;
		await act(async () => approve.click());
		await settle();
		expect(mutations("tediApprovals.resolve")).toEqual([
			expect.objectContaining({ id: "approval-0", status: "approved" }),
		]);
	});

	it("keeps the exact request and linked-request review behind Details", async () => {
		viewport(false);
		asApprover();
		api.reads["tediApprovals.list"] = { data: [runtimeApproval("approval-1")] };
		api.reads["tediApprovals.getReviewManifest"] = {
			manifestHash: "hash-1",
			actions: [],
		};
		const page = await mount(<WorkApprovalsPage />);
		// The card names the request in words; its id stays in the details.
		const card = page.host.querySelector("[data-approval-card]")!;
		expect(card.textContent ?? "").not.toContain("approval-1");
		const details = [
			...card.querySelectorAll<HTMLButtonElement>("button"),
		].find((button) => button.textContent?.trim() === "Details")!;
		await act(async () => details.click());
		await settle();
		const linked = [
			...page.host.querySelectorAll<HTMLButtonElement>("button"),
		].find((button) => button.textContent?.trim() === "Check linked requests")!;
		await act(async () => linked.click());
		await settle();
		expect(
			page.host.querySelector('[aria-label="Review selected exact requests"]'),
		).not.toBeNull();
	});
});

describe("Work interactions", () => {
	it("shows assigned requests first and reveals the request form on demand", async () => {
		viewport(false);
		const page = await mount(<Questions />);
		const views = page.host.querySelector('[aria-label="Request view"]');
		expect(views?.textContent).toContain("Requested by me");
		const queue = page.host.querySelector(
			'[aria-labelledby="interaction-queue-title"]',
		)!;
		const ask = [...page.host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Ask for input",
		)!;
		expect(ask.closest('[data-slot="page-toolbar"]')).not.toBeNull();
		expect(ask.getAttribute("aria-expanded")).toBe("false");
		expect(page.host.querySelector("form")).toBeNull();
		expect(queue.textContent).toContain("Assigned to me");
		await act(async () => ask.click());
		const form = page.host.querySelector("#ask-for-input-form")!;
		expect(ask.getAttribute("aria-expanded")).toBe("true");
		expect(
			form.compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(page.host.querySelectorAll("form")).toHaveLength(1);
		const create = [...page.host.querySelectorAll("button")].find((button) =>
			button.textContent?.trim().startsWith("Create "),
		)!;
		await act(async () => create.form!.requestSubmit());
		await settle();
		expect(mutations("workInteractions.create")).toEqual([]);
		expect(page.host.textContent).toContain(
			"Choose what this request is about.",
		);
		// Nobody types an id: both targets are pickers.
		expect(page.host.querySelector('input[placeholder*="UUID"]')).toBeNull();
		expect(page.host.textContent).not.toContain("Context id");
	});

	it("keeps the request form out of the phone queue until opened", async () => {
		viewport(true);
		const page = await mount(<Questions />);
		expect(page.host.querySelector("#ask-for-input-form")).toBeNull();
		const ask = [...page.host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Ask for input",
		)!;
		await act(async () => ask.click());
		expect(page.host.querySelector("#ask-for-input-form")).not.toBeNull();
	});

	it("closes a submitted request and shows it in the requested view", async () => {
		viewport(false);
		api.reads["userSettings.getContext"] = {
			organization: { id: "org-1", appearance: {} },
		};
		api.reads["members.listMembers"] = {
			data: [
				{
					descopeUserId: OWNER,
					userId: OWNER,
					name: "Olivia Owner",
					email: "olivia@example.com",
					kind: "human",
				},
			],
		};
		api.reads["externalAgentIdentity.listPrincipals"] = [];
		api.reads["workItems.list"] = {
			data: [{ id: "work-1", title: "Refund policy", version: 1 }],
			nextCursor: null,
		};
		const page = await mount(<Questions />);
		const ask = [...page.host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Ask for input",
		)!;
		await act(async () => ask.click());
		await page.pick("Choose a Work Item", "Refund policy");
		await page.pick("Choose a person", "Olivia Owner");
		await page.type("Subject", "Confirm refund policy");
		await page.type("Prompt", "Which policy applies?");
		await page.submit("Create Question");
		expect(mutations("workInteractions.create")[0]).toMatchObject({
			workItemId: "work-1",
			subject: "Confirm refund policy",
			requestedFrom: { type: "user", id: OWNER },
		});
		expect(page.host.querySelector("#ask-for-input-form")).toBeNull();
		expect(
			page.host.querySelector('[aria-labelledby="interaction-queue-title"]')
				?.textContent,
		).toContain("Requested by me");
	});

	it("attributes a chat-linked owner request to Codex without inventing a chat name", async () => {
		viewport(false);
		api.reads["workInteractions.get"] = {
			request: {
				id: "request-1",
				subject: "Dinner notes",
				kind: "question",
				version: 1,
				creatorType: "user",
				creatorId: "owner-1",
				requestedFromId: "owner-1",
				prompt: "What did you agree?",
				metadata: { originChatId: "chat-1", agentHarness: "codex" },
			},
			effectiveState: "open",
			canRespond: true,
			canCancel: true,
			responses: { data: [], hasMore: false, nextCursor: null },
		};
		const page = await mount(<WorkInteractionPage requestId="request-1" />);
		expect(page.host.querySelector(".fd-proposer")?.textContent).toContain(
			"Codex",
		);
		expect(page.host.textContent).toContain("What did you agree?");
		expect(page.host.textContent).toContain("Answer");
		expect(
			page.host
				.querySelector('[data-kumo-part="default-trigger"]')
				?.getAttribute("aria-expanded"),
		).toBe("false");
	});

	it("keeps one action boundary and a quiet response collection on the detail page", async () => {
		viewport(false);
		api.reads["workInteractions.get"] = {
			request: {
				id: "request-1",
				subject: "Confirm refund policy",
				kind: "question",
				version: 1,
				creatorType: "user",
				creatorId: "owner-1",
				requestedFromId: null,
				prompt: "Can we refund within 30 days?",
				metadata: { originChatTitle: "OS" },
			},
			effectiveState: "open",
			canRespond: true,
			canCancel: true,
			responses: { data: [], hasMore: false, nextCursor: null },
		};
		const page = await mount(<WorkInteractionPage requestId="request-1" />);
		expect(page.host.querySelector('[data-slot="page"]')!.className).toBe(
			pageClass("lg"),
		);
		expect(
			page.host.querySelector('a[href="/work?tab=needs-you"]'),
		).not.toBeNull();
		expect(page.host.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
		expect(page.host.textContent).toContain("OS");
		expect(page.host.textContent).not.toContain("Responses (0)");
		expect(page.host.textContent).toContain("Can we refund within 30 days?");
		const why = [
			...page.host.querySelectorAll('[data-kumo-part="default-trigger"]'),
		].find((trigger) => trigger.textContent === "Why am I seeing this?");
		expect(why?.getAttribute("aria-expanded")).toBe("false");
		await page.submit("Answer");
		expect(mutations("workInteractions.respond")).toEqual([]);
		await page.type("Your answer", "  Keep access passwordless.  ");
		await page.submit("Answer");
		expect(mutations("workInteractions.respond")).toEqual([
			{
				requestId: "request-1",
				expectedRequestVersion: 1,
				responseKind: "answer",
				body: "Keep access passwordless.",
				resolvesRequest: true,
				metadata: {
					source: "os-decision-card",
					cardAction: "answer",
					feedbackSignal: "answer",
					decisionClass: "question",
					decisionChoice: "approve",
					elapsedMs: expect.any(Number),
				},
			},
		]);
	});
});

describe("External action requests", () => {
	function request(url: string, state = "open", canRespond = true) {
		api.reads["workInteractions.get"] = {
			request: {
				id: "request-1",
				version: 1,
				subject: "Set up reviewer sign-in",
				kind: "input",
				creatorType: "user",
				creatorId: "owner-1",
				requestedFromId: null,
				prompt: "Complete reviewer sign-in on the provider site.",
				metadata: {
					originChatTitle: "OS",
					externalAction: { label: "Open sign-in", url },
				},
			},
			effectiveState: state,
			canRespond,
			canCancel: false,
			responses: { data: [], hasMore: false, nextCursor: null },
		};
	}
	it("shows an external step without collecting an answer or marking it done", async () => {
		request("https://accounts.google.com/");
		const page = await mount(<WorkInteractionPage requestId="request-1" />);
		expect(page.host.textContent).toContain("OS");
		expect(page.host.querySelector("input, textarea")).toBeNull();
		expect(page.host.textContent).toContain(
			"Complete reviewer sign-in on the provider site.",
		);
		const link = page.host.querySelector(
			'a[href="https://accounts.google.com/"]',
		)!;
		expect(link.textContent).toBe("Open sign-in");
		expect(link.getAttribute("rel")).toContain("noopener");
		expect(page.host.querySelector("form, textarea")).toBeNull();
		expect(mutations("workInteractions.respond")).toEqual([]);
	});
	it.each([
		"javascript:alert(1)",
		"http://example.com",
		"https://user:password@example.com",
	])("rejects unsafe action URL %s", async (url) => {
		request(url);
		const page = await mount(<WorkInteractionPage requestId="request-1" />);
		expect(page.host.textContent).not.toContain("Open sign-in");
		expect(
			page.host.querySelector('textarea[aria-label="Your answer"]'),
		).not.toBeNull();
	});
	it("shows the person's not-useful answer instead of a plain cancelled card", async () => {
		api.reads["workInteractions.get"] = {
			request: {
				id: "request-1",
				version: 2,
				subject: "Convert the browser seat",
				kind: "handoff",
				creatorType: "external_agent",
				creatorId: "agent-1",
				requestedFromId: "owner-1",
				prompt: "Change the seat role.",
				metadata: {
					curation: {
						schema: "tedix.deck-curation.v1",
						revision: 2,
						draftBody: null,
						status: "cancelled",
						successorId: null,
						penalty: 0,
						reason: "Not useful: already decided",
						evidenceRefs: [],
						model: null,
						exampleIds: [],
						notUseful: {
							reason: "already_decided",
							sourceKey: "external_agent:agent-1",
							classKey: "decide|external_agent:agent-1",
							at: "2026-11-05T08:44:00.000Z",
						},
					},
				},
			},
			effectiveState: "cancelled",
			canRespond: false,
			canCancel: false,
			responses: { data: [], hasMore: false, nextCursor: null },
		};
		const page = await mount(<WorkInteractionPage requestId="request-1" />);
		const status = page.host.querySelector("[data-decision-outcome]");
		expect(status?.textContent).toMatch(
			/^You said not needed — already decided · \S+/,
		);
		expect(page.host.textContent).not.toContain("Withdrawn");
		expect(page.host.textContent).not.toContain("already_decided");
	});
	it.each([
		["cancelled", true],
		["resolved", true],
		["open", false],
	] as const)(
		"preserves state %s and recipient permission %s",
		async (state, canRespond) => {
			request("https://accounts.google.com/", state, canRespond);
			const page = await mount(<WorkInteractionPage requestId="request-1" />);
			expect(page.host.textContent).not.toContain("Open sign-in");
			expect(page.host.querySelector("form, textarea")).toBeNull();
			if (state !== "open")
				expect(page.host.textContent).toContain(
					state === "cancelled"
						? "Withdrawn by the agent that asked"
						: "Request closed",
				);
			expect(
				page.host.querySelector('textarea[aria-label="Your answer"]'),
			).toBeNull();
		},
	);
});

describe("Computer limits", () => {
	it("uses a schema-backed shared limit form that closes on phones after saving", async () => {
		viewport(true);
		asApprover();
		api.reads["workItems.listResourcePools"] = {
			data: [
				{
					pool: {
						id: "pool-1",
						resourceKey: "repo:acme/app",
						allocationMode: "exclusive",
						capacity: 1,
						version: 3,
					},
					activeReserved: 0,
					effectiveAvailable: 1,
				},
			],
			nextCursor: null,
		};
		const page = await mount(
			<ComputerLimitsPage onFullOnlyChange={() => {}} />,
		);
		// Editing a limit opens its form on phones with the limit's values.
		const edit = [
			...page.host.querySelectorAll<HTMLButtonElement>("button"),
		].find((button) => button.textContent?.trim() === "Edit")!;
		await act(async () => edit.click());
		const surface = page.host.querySelector<HTMLElement>(
			'[data-kumo-component="ResponsiveFormSurface"]',
		)!;
		expect(surface.dataset.responsiveFormState).toBe("open");
		await page.submit("Save limit");
		expect(mutations("workItems.putResourcePool")[0]).toMatchObject({
			resourceKey: "repo:acme/app",
			allocationMode: "exclusive",
			expectedVersion: 3,
		});
		expect(
			page.host.querySelector('[data-kumo-component="ResponsiveFormSurface"]'),
		).toBeNull();
	});

	it("refuses an invalid budget amount before any write", async () => {
		viewport(true);
		asApprover();
		api.reads["workItems.listBudgetEnvelopes"] = { data: [], nextCursor: null };
		const page = await mount(<UsageBudgets />);
		const add = [
			...page.host.querySelectorAll<HTMLButtonElement>("button"),
		].find((button) => button.textContent?.trim() === "Add a budget")!;
		await act(async () => add.click());
		await page.type("Spending limit (US dollars)", "ten");
		await page.submit("Add budget");
		expect(mutations("workItems.putBudgetEnvelope")).toEqual([]);
		expect(page.host.textContent).toContain(
			"Enter an amount in dollars, like 25 or 12.50.",
		);
		// No id or "micros" fields: a named picker and dollar amounts.
		expect(page.host.textContent).not.toContain("Scope id");
		expect(page.host.textContent).not.toContain("micros");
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
		expect(page.host.textContent).toContain("Off");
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

describe("Work case detail", () => {
	const TASK = "11111111-1111-4111-8111-111111111111";
	const PROJECT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const PROJECT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const PROJECT_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
	const OTHER_STREAM = "22222222-2222-4222-8222-222222222222";
	const workStream = (stage: string) => ({
		workCase: {
			id: "case-1",
			title: "Refund backlog",
			kind: "operations",
			stage,
			version: 2,
			projectId: null,
			accountableOwnerId: OWNER,
		},
		notes: [] as unknown[],
		items: {
			data: [
				{
					id: "attachment-1",
					workItemId: TASK,
					rationale: "Customers wait on it",
				},
			],
			nextCursor: null,
		},
	});

	it("picks tasks and epics by title and never shows raw ids", async () => {
		viewport(false);
		api.reads["workItems.getCase"] = workStream("planning");
		api.reads["workItems.getById"] = {
			workItem: { id: TASK, title: "Refund the March orders" },
		};
		api.reads["workItems.listCases"] = {
			data: [
				{ id: "case-1", title: "Refund backlog" },
				{ id: OTHER_STREAM, title: "Supplier audit" },
			],
			nextCursor: null,
		};
		const page = await mount(<WorkCasePage caseId="case-1" />);
		// No typed-id fields remain; both actions start disabled until a pick.
		expect(page.host.querySelector('input[placeholder*="UUID"]')).toBeNull();
		expect(page.host.textContent).not.toContain("Work Item id");
		for (const label of ["Add Work Item"]) {
			const button = [...page.host.querySelectorAll("button")].find(
				(candidate) => candidate.textContent?.trim() === label,
			);
			expect(button?.disabled, label).toBe(true);
		}
		expect(
			page.host.querySelector('[aria-label="Choose a Work Item"]'),
		).not.toBeNull();
		// Lists name tasks and epics by title.
		const task = page.host.querySelector("[data-case-task]")!;
		expect(task.textContent).toBe(
			"Refund the March orders — Customers wait on it",
		);
		expect(page.host.textContent).not.toContain(TASK);
		expect(page.host.textContent).not.toContain(OTHER_STREAM);
		await page.submit("Add Work Item");
		expect(
			api.calls.filter((call) =>
				["workItems.attachCaseWorkItem"].includes(call.path),
			),
		).toEqual([]);
	});

	it("shows the owner, target date and proof, and saves changes", async () => {
		viewport(false);
		const stream = workStream("executing");
		api.reads["workItems.getCase"] = {
			...stream,
			workCase: {
				...stream.workCase,
				accountableOwnerType: "user",
				targetResolutionAt: "2031-12-30T09:30:00.000Z",
				proofRef: "https://example.test/refund-report",
			},
		};
		const page = await mount(<WorkCasePage caseId="case-1" />);
		expect(page.host.querySelector("[data-epic-owner]")).not.toBeNull();
		expect(
			page.host
				.querySelector("[data-epic-target] time")
				?.getAttribute("dateTime"),
		).toBe("2031-12-30T09:30:00.000Z");
		expect(
			page.host.querySelector("[data-epic-proof] a")?.getAttribute("href"),
		).toBe("https://example.test/refund-report");
		await page.type("Proof of delivery", "  Signed handover, file 12  ");
		await page.submit("Save");
		expect(mutations("workItems.updateCase")[0]).toEqual({
			caseId: "case-1",
			expectedVersion: 2,
			targetResolutionAt: "2031-12-30T09:30:00.000Z",
			proofRef: "Signed handover, file 12",
		});
	});

	it("says plainly when an epic has no target date or proof", async () => {
		viewport(false);
		api.reads["workItems.getCase"] = workStream("planning");
		const page = await mount(<WorkCasePage caseId="case-1" />);
		expect(page.host.querySelector("[data-epic-target]")?.textContent).toBe(
			"Target dateNo target date yet",
		);
		expect(page.host.querySelector("[data-epic-proof]")?.textContent).toBe(
			"Proof of deliveryNo proof yet",
		);
		await page.submit("Save");
		expect(mutations("workItems.updateCase")[0]).toEqual({
			caseId: "case-1",
			expectedVersion: 2,
			targetResolutionAt: null,
			proofRef: null,
		});
	});

	it("moves an epic to another project and recovers from a version conflict", async () => {
		viewport(false);
		api.reads["workItems.getCase"] = workStream("planning");
		api.reads["projects.getPortfolio"] = {
			data: [
				{ project: { id: PROJECT_A, name: "Alpha", archivedAt: null } },
				{ project: { id: PROJECT_B, name: "Beta", archivedAt: null } },
				{ project: { id: PROJECT_C, name: "Old", archivedAt: "2030-01-01" } },
			],
		};
		api.reads["userSettings.getContext"] = {
			authority: { role: "member", permissions: [] },
		};
		const hidden = await mount(<WorkCasePage caseId="case-1" />);
		expect(hidden.host.textContent).not.toContain("Move to project");
		document.body.replaceChildren();

		api.reads["userSettings.getContext"] = {
			authority: { role: "admin", permissions: [] },
		};
		const page = await mount(<WorkCasePage caseId="case-1" />);
		await page.submit("Move to project");
		const dialog = document.querySelector('[role="alertdialog"]')!;
		const move = () =>
			[...dialog.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "Move",
			)!;
		expect(move().disabled).toBe(true);
		const options = () => [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		];
		await act(async () =>
			dialog
				.querySelector<HTMLElement>('[aria-label="Choose a project"]')!
				.click(),
		);
		await settle();
		expect(options().map((option) => option.textContent?.trim())).toEqual([
			"Alpha",
			"Beta",
		]);
		await act(async () =>
			options()
				.find((option) => option.textContent?.trim() === "Beta")!
				.click(),
		);
		await settle();

		api.reads["workItems.moveCase"] = Promise.reject(
			Object.assign(new Error("Version conflict"), { code: "CONFLICT" }),
		);
		const reads = () => mutations("workItems.getCase").length;
		const before = reads();
		await act(async () => move().click());
		await settle();
		expect(mutations("workItems.moveCase")).toEqual([
			{ caseId: "case-1", projectId: PROJECT_B, expectedVersion: 2 },
		]);
		expect(dialog.textContent).toContain("This epic changed");
		expect(reads()).toBeGreaterThan(before);

		api.reads["workItems.moveCase"] = {
			...workStream("planning").workCase,
			projectId: PROJECT_B,
			version: 3,
		};
		await act(async () => move().click());
		await settle();
		expect(mutations("workItems.moveCase")).toHaveLength(2);
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
	});

	it("posts a comment and shows it in the epic thread", async () => {
		viewport(false);
		api.reads["workItems.getCase"] = workStream("planning");
		const page = await mount(<WorkCasePage caseId="case-1" />);
		expect(page.host.querySelector("[data-epic-comment]")).toBeNull();
		const post = () =>
			[...page.host.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === "Post comment",
			)!;
		expect(post().disabled).toBe(true);

		const note = {
			id: "33333333-3333-4333-8333-333333333333",
			caseId: "case-1",
			authorType: "user",
			authorId: OWNER,
			body: "Refunds wait on finance sign-off",
			createdAt: "2031-12-30T09:30:00.000Z",
		};
		api.reads["workItems.addCaseComment"] = note;
		api.reads["workItems.getCase"] = {
			...workStream("planning"),
			notes: [note],
		};
		await page.type("Add a comment", "  Refunds wait on finance sign-off ");
		await page.submit("Post comment");
		expect(mutations("workItems.addCaseComment")).toEqual([
			{ caseId: "case-1", body: "Refunds wait on finance sign-off" },
		]);
		expect(
			page.host.querySelector("[data-epic-comment]")?.textContent,
		).toContain("Refunds wait on finance sign-off");
		expect(
			page.host.querySelector<HTMLTextAreaElement>(
				'textarea[aria-label="Add a comment"]',
			)?.value,
		).toBe("");
	});

	it("lets an admin reopen a closed epic and hides it from members", async () => {
		viewport(false);
		const buttonLabels = (host: HTMLElement) =>
			[...host.querySelectorAll("button")].map((button) =>
				button.textContent?.trim(),
			);
		api.reads["workItems.getCase"] = workStream("closed");
		api.reads["userSettings.getContext"] = {
			authority: { role: "member", permissions: [] },
		};
		const member = await mount(<WorkCasePage caseId="case-1" />);
		expect(buttonLabels(member.host)).not.toContain("Reopen");
		document.body.replaceChildren();

		api.reads["userSettings.getContext"] = {
			authority: { role: "admin", permissions: [] },
		};
		const page = await mount(<WorkCasePage caseId="case-1" />);
		expect(buttonLabels(page.host)).toContain("Reopen");
		expect(buttonLabels(page.host)).not.toContain("Planning");

		api.reads["workItems.reopenCase"] = {
			...workStream("investigating").workCase,
			version: 3,
		};
		api.reads["workItems.getCase"] = {
			...workStream("investigating"),
			workCase: { ...workStream("investigating").workCase, version: 3 },
		};
		await page.submit("Reopen");
		expect(mutations("workItems.reopenCase")).toEqual([
			{ caseId: "case-1", expectedVersion: 2, stage: "investigating" },
		]);
		expect(buttonLabels(page.host)).not.toContain("Reopen");
		expect(buttonLabels(page.host)).toContain("Planning");
	});

	it("labels a stage change while it is pending", async () => {
		viewport(false);
		api.reads["workItems.getCase"] = workStream("investigating");
		api.reads["workItems.updateCase"] = new Promise(() => undefined);
		const page = await mount(<WorkCasePage caseId="case-1" />);
		await page.submit("Planning");
		const stage = [...page.host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Moving to Planning…",
		);
		expect(stage?.disabled).toBe(true);
	});
});

describe("Proposal decision cards", () => {
	it.each([
		["Yes, start", "handoff_accepted", true, "start"],
		["Not now", "handoff_declined", false, "not-now"],
		["Never", "handoff_declined", true, "never"],
	] as const)(
		"records %s as a valid handoff response",
		async (label, responseKind, resolvesRequest, cardAction) => {
			api.reads["workInteractions.get"] = {
				request: {
					id: "proposal-1",
					kind: "handoff",
					version: 4,
					subject: "Tedix can draft the harbor timetable",
					prompt: "Robin can prepare a timetable for review.",
					metadata: {},
				},
				effectiveState: "open",
				canRespond: true,
				canCancel: false,
				responses: { data: [], hasMore: false, nextCursor: null },
			};
			const page = await mount(<WorkInteractionPage requestId="proposal-1" />);
			expect(page.host.querySelector("input,textarea")).toBeNull();
			await page.submit(label);
			expect(mutations("workInteractions.respond")).toEqual([
				expect.objectContaining({
					requestId: "proposal-1",
					expectedRequestVersion: 4,
					responseKind,
					resolvesRequest,
					metadata: expect.objectContaining({
						source: "os-decision-card",
						cardAction,
					}),
				}),
			]);
		},
	);
});

describe("Lane outcome cards", () => {
	it.each([
		["Done", "done", true],
		["Snooze 1 day", "snooze", false],
	] as const)(
		"preserves the existing %s action",
		async (label, laneAction, resolvesRequest) => {
			api.reads["workInteractions.get"] = {
				request: {
					id: "lane-question",
					kind: "question",
					version: 2,
					subject: "Confirm the harbor address",
					prompt: "Robin prepared the route. Confirm the address.",
					metadata: {
						followThrough: { laneHandoff: { nextClick: "Confirm address" } },
					},
				},
				effectiveState: "open",
				canRespond: true,
				canCancel: false,
				responses: { data: [], hasMore: false, nextCursor: null },
			};
			const page = await mount(
				<WorkInteractionPage requestId="lane-question" />,
			);
			expect(page.host.querySelector("input,textarea")).toBeNull();
			await page.submit(label);
			expect(mutations("workInteractions.respond")).toEqual([
				expect.objectContaining({
					requestId: "lane-question",
					responseKind: "answer",
					resolvesRequest,
					metadata: expect.objectContaining({
						laneAction,
						source: "os-decision-card",
					}),
				}),
			]);
		},
	);
});
