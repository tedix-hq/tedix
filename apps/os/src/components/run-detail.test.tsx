import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillRun } from "@tedix/api-contract/schemas/skill-run-schemas";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const calls = vi.hoisted(() => [] as Array<{ path: string; input: unknown }>);
const getCallCosts = vi.hoisted(() => vi.fn().mockResolvedValue({ costs: [] }));
const pauseWorkflow = vi.hoisted(() => vi.fn());
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: { role: "member" } } }),
}));
vi.mock("@/lib/api", () => {
	const client = (path: string[]): unknown =>
		new Proxy(
			(input: unknown) => {
				const key = path.join(".");
				calls.push({ path: key, input });
				if (key === "tediUsage.getCallCosts") return getCallCosts();
				if (key === "skills.pauseWorkflow") return pauseWorkflow();
				// Refetches after an action must still see well-formed reads.
				return Promise.resolve(
					key === "skills.listWorkflowRetryCandidates"
						? { candidates: [] }
						: key === "workItems.list"
							? { data: [] }
							: { runId: "run-new" },
				);
			},
			{
				get: (_target, name) =>
					typeof name === "string" ? client([...path, name]) : undefined,
			},
		);
	return { osApi: client([]) };
});
vi.mock("@/lib/tedi-permissions", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/tedi-permissions")>()),
	useCanManageTedis: () => true,
}));
vi.mock("@tanstack/react-router", () => ({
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
	Outlet: () => null,
	useNavigate: () => () => {},
	useParams: () => ({ skillId: "skill-1", runId: "run-1" }),
	useRouterState: ({
		select,
	}: {
		select: (state: { location: { pathname: string } }) => unknown;
	}) => select({ location: { pathname: "/skills/skill-1/runs" } }),
}));

const { RunDetailPage } = await import("./run-detail");
const { RunTechnicalSection } = await import("./run-detail-sections");
const runs = await import("@/lib/query-options/runs");
const { osQueryKeys } = await import("@/lib/os-query-options");

const cleanups: Array<() => void> = [];
afterEach(() => {
	cleanups.splice(0).forEach((cleanup) => cleanup());
	calls.length = 0;
	getCallCosts.mockReset().mockResolvedValue({ costs: [] });
	pauseWorkflow.mockReset();
	document.body.replaceChildren();
});

async function mount(element: ReactNode, seed: (client: QueryClient) => void) {
	const client = new QueryClient({
		defaultOptions: {
			// Seeded data is the whole truth for these renders: never refetch it.
			queries: {
				enabled: false,
				retry: false,
				staleTime: Number.POSITIVE_INFINITY,
			},
			mutations: { retry: false },
		},
	});
	seed(client);
	const invalidated: unknown[] = [];
	const invalidate = client.invalidateQueries.bind(client);
	client.invalidateQueries = (async (
		filters?: Parameters<typeof invalidate>[0],
	) => {
		invalidated.push(filters?.queryKey);
		return invalidate(filters);
	}) as typeof client.invalidateQueries;
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>{element}</QueryClientProvider>,
		),
	);
	cleanups.push(() => act(() => root.unmount()));
	const click = async (text: string) => {
		const target = [
			...document.body.querySelectorAll<HTMLElement>("button"),
		].find((button) => button.textContent?.trim() === text)!;
		await act(async () => {
			target.click();
			for (let tick = 0; tick < 3; tick += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
	};
	return { client, invalidated, click };
}

describe("run recovery actions", () => {
	it("shows a cost read failure with Retry before showing an empty result", async () => {
		const firstRead = Promise.withResolvers<never>();
		getCallCosts.mockReturnValueOnce(firstRead.promise);
		const { click } = await mount(<RunDetailPage />, (client) =>
			client.setQueryData(
				runs.workflowRunInspectQueryOptions("run-1").queryKey,
				{
					run: {
						id: "run-1",
						status: "completed",
						tediId: "tedi-1",
						skillId: "skill-1",
					},
					revision: { skillSlug: "customer-export" },
					steps: [],
					toolCalls: [],
					warnings: [],
				} as never,
			),
		);
		const empty = "No cost was recorded for this run";
		expect(
			document.querySelector('[aria-label="Loading costs"]'),
		).not.toBeNull();
		expect(document.body.textContent).not.toContain(empty);

		await act(async () => {
			firstRead.reject(new TypeError("Failed to fetch"));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(document.body.textContent).toContain("Costs could not be loaded");
		expect(document.body.textContent).not.toContain(empty);

		await click("Retry");
		expect(getCallCosts).toHaveBeenCalledTimes(2);
		expect(document.body.textContent).toContain(empty);
	});

	it("clears the failed Pause alert after Resume succeeds", async () => {
		pauseWorkflow.mockRejectedValueOnce(new Error("Pause response was lost."));
		const queryKey = runs.workflowRunInspectQueryOptions("run-1").queryKey;
		const inspection = {
			run: {
				id: "run-1",
				status: "running",
				tediId: "tedi-1",
				skillId: "skill-1",
			},
			revision: { skillSlug: "customer-export" },
			steps: [],
			toolCalls: [],
			warnings: [],
		};
		const { client, click } = await mount(<RunDetailPage />, (client) =>
			client.setQueryData(queryKey, inspection as never),
		);

		const alert = () => document.body.querySelector('[data-slot="alert"]');
		await click("Pause");
		expect(alert()?.textContent).toContain("Pause response was lost.");

		// A later read observes that the server paused the run.
		await act(async () => {
			client.setQueryData(queryKey, {
				...inspection,
				run: { ...inspection.run, status: "paused" },
			} as never);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await click("Resume");

		expect(calls).toContainEqual({
			path: "skills.resumeWorkflow",
			input: { runId: "run-1" },
		});
		expect(alert()).toBeNull();
	});

	it("shows a readable version check error and retries the read", async () => {
		const refetch = vi.fn();
		const { click } = await mount(
			<RunTechnicalSection
				run={{ skillId: "skill-1", status: "completed" } as SkillRun}
				definitionHealth={{
					data: undefined,
					error: new TypeError("Failed to fetch"),
					isError: true,
					isPending: false,
					refetch,
				}}
			/>,
			() => {},
		);
		await click("Technical details");
		expect(document.body.textContent).toContain(
			"The skill's version could not be checked.",
		);
		expect(document.body.textContent).not.toContain("Failed to fetch");
		await click("Retry");
		expect(refetch).toHaveBeenCalledOnce();
	});

	it("retries a failed run only through the engine-verified token", async () => {
		const { click, invalidated } = await mount(<RunDetailPage />, (client) => {
			client.setQueryData(
				runs.workflowRunInspectQueryOptions("run-1").queryKey,
				{
					run: {
						id: "run-1",
						status: "failed",
						tediId: "tedi-1",
						skillId: "skill-1",
					},
					revision: { skillSlug: "customer-export" },
					steps: [],
					toolCalls: [],
					warnings: [],
				} as never,
			);
			client.setQueryData(runs.workflowRetryCandidatesQueryOptions().queryKey, {
				candidates: [{ runId: "run-1", restartId: "restart-7" }],
			} as never);
		});
		await click("Retry");
		await click("Retry run");
		expect(
			calls.find((call) => call.path === "skills.restartWorkflow")?.input,
		).toMatchObject({
			runId: "run-1",
			restartId: "restart-7",
			confirmDestructive: true,
		});
		expect(invalidated).toContainEqual(osQueryKeys.skills());
	});

	it("rejects malformed event details and sends corrected details only after confirmation", async () => {
		const { click } = await mount(<RunDetailPage />, (client) =>
			client.setQueryData(
				runs.workflowRunInspectQueryOptions("run-1").queryKey,
				{
					run: {
						id: "run-1",
						status: "paused",
						tediId: "tedi-1",
						skillId: "skill-1",
					},
					revision: { skillSlug: "customer-export" },
					steps: [
						{
							path: "epochs/0/steps/wait/1/attempts/1.json",
							name: "wait",
							count: 1,
							executionEpoch: 0,
							kind: "wait_for_event",
							status: "waiting",
							data: { eventType: "customer.confirmed" },
						},
					],
					toolCalls: [],
					warnings: [],
				} as never,
			),
		);
		await click("Advanced: extra event details (JSON)");
		const details = document.body.querySelector<HTMLInputElement>(
			'input[aria-label="Extra event details (JSON object)"]',
		)!;
		const setDetails = (value: string) => {
			act(() => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)?.set?.call(details, value);
				details.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		setDetails("{bad");
		await click("Review event");
		await click("Send event");
		expect(
			document.body.querySelector('[aria-live="polite"]')?.textContent,
		).toBe("Enter the details as a JSON object.");
		expect(
			calls.some((call) => call.path === "skills.runWorkflowSendEvent"),
		).toBe(false);

		setDetails("{}");
		await click("Review event");
		expect(
			calls.some((call) => call.path === "skills.runWorkflowSendEvent"),
		).toBe(false);
		await click("Send event");
		expect(
			calls.find((call) => call.path === "skills.runWorkflowSendEvent")?.input,
		).toMatchObject({
			runId: "run-1",
			type: "customer.confirmed",
			payload: {},
		});
	});
});
