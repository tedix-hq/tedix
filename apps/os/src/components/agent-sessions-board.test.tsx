import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AgentSessionsBoard } from "./agent-sessions-board";
import { osQuery } from "@/lib/os-query-options";
import {
	discoveredAgentSessionsQueryOptions,
	workAgentSessionsQueryOptions,
} from "@/lib/query-options/work-operations";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/components/runners-now-block", () => ({
	RunnersNowBlock: () => null,
}));
vi.mock("@/components/deck-attention-metrics", () => ({
	DeckAttentionMetrics: () => null,
}));

const at = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
const row = {
	state: "working",
	effectiveState: "working",
	summary: "",
	projectId: null,
	workItemId: null,
	stateSince: at,
	lastEventAt: at,
} as const;
const counts = {
	needs_you: 0,
	error: 0,
	done: 0,
	working: 0,
	idle: 0,
	ended: 0,
};

it("shows an offline computer's session in Chat with its limits, not as a Work run", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	client.setQueryData(workAgentSessionsQueryOptions(true, false).queryKey, {
		counts,
		sessions: [
			{
				...row,
				id: "00000000-0000-4000-8000-000000000001",
				harness: "t3",
				sessionKey: "t3:thread",
				label: "Managed thread",
				workItemId: "work-1",
			},
		],
	});
	client.setQueryData(discoveredAgentSessionsQueryOptions().queryKey, {
		counts,
		sessions: [
			{
				...row,
				id: "00000000-0000-4000-8000-000000000002",
				harness: "opencode",
				sessionKey: "ses_own",
				label: "Own OpenCode chat",
				workItemId: "work-2",
				machineName: "Laptop",
			},
		],
	});
	client.setQueryData(osQuery.machines.list.queryOptions().queryKey, {
		machines: [
			{
				machineName: "Laptop",
				executors: [],
				lastSeenAt: at,
				cliVersion: null,
				machineTools: [],
				online: false,
			},
		],
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<AgentSessionsBoard config={{ version: 1 }} sessionControls />
				</QueryClientProvider>,
			),
		);
		expect(host.textContent).toContain("Managed thread");
		expect(host.textContent).toContain("Offline · last seen 3h ago");
		const open = [...host.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("Own OpenCode chat"),
		);
		await act(async () => open?.click());
		expect(document.body.textContent).toContain("Laptop is offline.");
		expect(document.body.textContent).toContain(
			"Answers wait until this computer is back online.",
		);
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});
