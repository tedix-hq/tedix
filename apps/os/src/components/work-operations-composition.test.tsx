/** Reads resolve from a fake API keyed by procedure path. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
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

const { UsageBudgets } = await import("./usage-budgets");
const { WorkDashboardApp } = await import("./work-dashboard-app");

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
	return { host, type, submit };
}

async function settle() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

const mutations = (path: string) =>
	api.calls.filter((call) => call.path === path).map((call) => call.input);

/** The approvals inbox lists only what this account may decide. */
const asApprover = () => {
	api.reads["userSettings.getContext"] = {
		authority: { role: "owner", permissions: ["os:approve"] },
	};
};

describe("Usage budgets", () => {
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
		expect(
			page.host.querySelector(
				'a[href="/work/projects/44444444-4444-4444-8444-444444444444"]',
			)?.textContent,
		).toBe("Project name not listed");
		expect(
			page.host.querySelector('button[aria-label="Copy project ID"]')
				?.textContent,
		).toBe("44444444-4444-4444-8444-444444444444");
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
	viewport(false);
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
