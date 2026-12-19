import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { GetWorkInteractionResultSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { expect, it, vi } from "vite-plus/test";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { WorkInteractionDecisionCard } from "./work-interaction-decision-card";
import { WorkItemLaneRetry } from "./work-item-status";

const mocks = vi.hoisted(() => ({
	readiness: vi.fn(),
	grant: vi.fn(),
	get: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "workItems"
					? { getReadiness: mocks.readiness, grantLaneAttempt: mocks.grant }
					: key === "workInteractions"
						? { get: mocks.get }
						: Reflect.get(target, key),
		}),
	};
});

it("displays the last failure and refreshes readiness after an owner clicks Allow one more run", async () => {
	const itemId = "00000001-0000-4000-8000-000000000001";
	const retry = {
		workItemVersion: 3,
		attemptId: "00000002-0000-4000-8000-000000000002",
		summary: "The build failed.",
	};
	const held = {
		workItemId: itemId,
		state: "evaluation_required",
		ready: false,
		laneRetry: retry,
		reasons: [],
		derivedAt: "2026-12-10T09:00:00.000Z",
		gates: [],
	} as const;
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	const readinessOptions = workItemReadinessQueryOptions(itemId);
	client.setQueryData(readinessOptions.queryKey, {
		...held,
		reasons: [],
		gates: [],
	});
	const context = operationalContextQueryOptions();
	client.setQueryData<unknown>(context.queryKey, {
		authority: { role: "member" },
	});
	mocks.readiness.mockResolvedValue({
		...held,
		state: "ready",
		ready: true,
		laneRetry: undefined,
	});
	mocks.grant.mockResolvedValue({});

	function Readiness() {
		const { data } = useQuery(readinessOptions);
		return data?.laneRetry ? (
			<WorkItemLaneRetry itemId={itemId} retry={data.laneRetry} />
		) : (
			<p>{data?.state}</p>
		);
	}

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<Readiness />
				</QueryClientProvider>,
			),
		);
		expect(container.textContent).toContain("The build failed.");
		expect(container.querySelector("button")).toBeNull();
		await act(async () => {
			client.setQueryData<unknown>(context.queryKey, {
				authority: { role: "owner" },
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const button = container.querySelector("button");
		expect(button?.textContent).toBe("Allow one more run");
		await act(async () => button?.click());
		expect(mocks.grant).toHaveBeenCalledWith(
			expect.objectContaining({
				id: itemId,
				attemptId: retry.attemptId,
				expectedWorkItemVersion: retry.workItemVersion,
			}),
		);
		await vi.waitFor(() =>
			expect(mocks.readiness).toHaveBeenCalledWith(
				{ id: itemId },
				expect.anything(),
			),
		);
		expect(client.getQueryData(readinessOptions.queryKey)).toMatchObject({
			state: "ready",
		});
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
		container.remove();
		client.clear();
	}
});

it("lets the Needs you recipient grant a retry directly from the decision", async () => {
	const itemId = "00000001-0000-4000-8000-000000000001";
	const requestId = `lane-failure-decision:${itemId}:3`;
	const attemptId = "00000002-0000-4000-8000-000000000002";
	const detail = GetWorkInteractionResultSchema.parse({
		request: {
			id: requestId,
			workItemId: itemId,
			orgId: "22222222-2222-4222-8222-222222222222",
			caseId: null,
			projectId: null,
			kind: "question",
			prompt: "This Work reached its run failure limit.",
			requestedFromType: "user",
			requestedFromId: "work-owner",
			creatorId: "tedix",
			creatorSessionId: null,
			state: "open",
			dueAt: null,
			expiresAt: null,
			resolvedAt: null,
			creatorType: "system",
			version: 1,
			subject: "Allow one more run of Build website",
			requestedAt: "2026-12-10T09:00:00.000Z",
			metadata: {
				source: "lane-failure-limit",
				laneRetry: {
					workItemVersion: 3,
					attemptId,
					summary: "Build command failed.",
				},
			},
		},
		canRespond: true,
		canCancel: false,
		effectiveState: "open",
		responses: { data: [], nextCursor: null, hasMore: false },
	});
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	client.setQueryData(
		workInteractionDetailQueryOptions(requestId).queryKey,
		detail,
	);
	client.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
		authority: { role: "member" },
	});
	mocks.get.mockResolvedValue({
		...detail,
		canRespond: false,
		effectiveState: "cancelled",
	});
	mocks.grant.mockResolvedValue({});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkInteractionDecisionCard requestId={requestId} />
				</QueryClientProvider>,
			),
		);
		expect(container.textContent).toContain("Build command failed.");
		const action = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Allow one more run",
		);
		expect(action).toBeDefined();
		await act(async () => action?.click());
		expect(mocks.grant).toHaveBeenLastCalledWith({
			id: itemId,
			attemptId,
			expectedWorkItemVersion: 3,
			reason: "Allowed one more run from Needs you.",
		});
		await vi.waitFor(async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(mocks.get).toHaveBeenCalled();
			expect(
				[...container.querySelectorAll("button")].some(
					(button) => button.textContent === "Allow one more run",
				),
			).toBe(false);
		});
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
		container.remove();
		client.clear();
	}
});
