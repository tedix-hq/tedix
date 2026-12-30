import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillWorkflowStep } from "@tedix/api-contract/schemas/skill-move-schemas";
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
const { workflowRunInspectQueryOptions, workflowRetryCandidatesQueryOptions } =
	await import("@/lib/query-options/runs");
const inspectKey = workflowRunInspectQueryOptions("run-1").queryKey;

const cleanups: Array<() => void> = [];
afterEach(() => {
	cleanups.splice(0).forEach((cleanup) => cleanup());
	calls.length = 0;
	getCallCosts.mockReset().mockResolvedValue({ costs: [] });
	pauseWorkflow.mockReset();
	document.body.replaceChildren();
});

async function mount(element: ReactNode, seed?: (client: QueryClient) => void) {
	const client = new QueryClient({
		defaultOptions: {
			// Disable background reads unless the page explicitly enables them.
			queries: {
				enabled: false,
				retry: false,
				staleTime: Number.POSITIVE_INFINITY,
			},
			mutations: { retry: false },
		},
	});
	seed?.(client);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>{element}</QueryClientProvider>,
		),
	);
	cleanups.push(() => act(() => root.unmount()));
	return client;
}

function mountRun(
	status: SkillRun["status"],
	{
		steps = [],
		restartId,
	}: { steps?: SkillWorkflowStep[]; restartId?: string } = {},
) {
	return mount(<RunDetailPage />, (client) => {
		client.setQueryData(inspectKey, {
			run: { id: "run-1", status, tediId: "tedi-1", skillId: "skill-1" },
			revision: { skillSlug: "customer-export" },
			steps,
			toolCalls: [],
			warnings: [],
		} as never);
		if (restartId) {
			client.setQueryData(workflowRetryCandidatesQueryOptions().queryKey, {
				candidates: [{ runId: "run-1", restartId }],
			} as never);
		}
	});
}

async function click(text: string) {
	const target = [...document.body.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === text,
	);
	if (!target) throw new Error(`Button not found: ${text}`);
	await act(async () => {
		target.click();
		for (let tick = 0; tick < 3; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

describe("run recovery actions", () => {
	it("shows a cost read failure with Retry before showing an empty result", async () => {
		const firstRead = Promise.withResolvers<never>();
		getCallCosts.mockReturnValueOnce(firstRead.promise);
		await mountRun("completed");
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

		await click("Try again");
		expect(document.body.textContent).toContain(empty);
	});

	it("clears the failed Pause alert after Resume succeeds", async () => {
		pauseWorkflow.mockRejectedValueOnce(new Error("Pause response was lost."));
		const client = await mountRun("running");

		const alert = () => document.body.querySelector('[data-slot="alert"]');
		await click("Pause");

		// A later read observes that the server paused the run.
		await act(async () => {
			client.setQueryData(
				inspectKey,
				(inspection) =>
					inspection && {
						...inspection,
						run: { ...inspection.run, status: "paused" as const },
					},
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(alert()?.textContent).toContain("Pause response was lost.");

		await click("Resume");
		expect(alert()).toBeNull();
	});

	it("shows a readable version check error and retries the read", async () => {
		const refetch = vi.fn();
		await mount(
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
		);
		await click("Technical details");
		expect(document.body.textContent).toContain(
			"The skill's version could not be checked.",
		);
		expect(document.body.textContent).not.toContain("Failed to fetch");
		await click("Try again");
		expect(refetch).toHaveBeenCalledOnce();
	});

	it("retries a failed run only through the engine-verified token", async () => {
		await mountRun("failed", { restartId: "restart-7" });
		await click("Run again");
		await click("Retry run");
		expect(
			calls.find((call) => call.path === "skills.restartWorkflow")?.input,
		).toMatchObject({
			runId: "run-1",
			restartId: "restart-7",
			confirmDestructive: true,
		});
	});

	it("rejects malformed event details and sends corrected details only after confirmation", async () => {
		await mountRun("paused", {
			steps: [
				{
					path: "epochs/0/steps/wait/1/attempts/1.json",
					name: "wait",
					count: 1,
					executionEpoch: 0,
					kind: "wait_for_event",
					status: "waiting",
					outcome: "pending",
					provenance: "step_artifact",
					mimeType: "application/json",
					sizeBytes: 0,
					data: { eventType: "customer.confirmed" },
				},
			],
		});
		const sentEvents = () =>
			calls.filter((call) => call.path === "skills.runWorkflowSendEvent");
		await click("Advanced");
		const details = document.body.querySelector<HTMLInputElement>(
			'input[aria-label="Extra details as JSON (optional)"]',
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
		await click("Continue the run");
		await click("Send and continue");
		expect(
			document.body.querySelector('[aria-live="polite"]')?.textContent,
		).toBe("Write the extra details as JSON, for example {} for none.");
		expect(sentEvents()).toHaveLength(0);

		setDetails("{}");
		await click("Continue the run");
		expect(sentEvents()).toHaveLength(0);
		await click("Send and continue");
		expect(sentEvents()).toMatchObject([
			{ input: { runId: "run-1", type: "customer.confirmed", payload: {} } },
		]);
	});
});
