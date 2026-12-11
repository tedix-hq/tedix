import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { expect, it, vi } from "vite-plus/test";
import {
	operationalContextQueryOptions,
	workItemReadinessQueryOptions,
} from "@/lib/os-query-options";
import { WorkItemLaneRetry } from "./work-factory-pages";

const mocks = vi.hoisted(() => ({ readiness: vi.fn(), grant: vi.fn() }));
vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "workItems"
					? { getReadiness: mocks.readiness, grantLaneAttempt: mocks.grant }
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
