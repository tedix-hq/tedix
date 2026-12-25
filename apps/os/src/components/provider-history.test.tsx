import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { ProviderHistory } from "./provider-history";
import { WorkActorDirectoryContext } from "./work-actor-avatar";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("names scheduled jobs and authors missing from the directory, never the raw ID", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, staleTime: Infinity } },
	});
	const knownId = "user_known_0001";
	const unknownId = "user_removed_9f3a2c";
	const jobId = "provider-credit-refresh";
	const revision = (n: number, updatedBy: string) => ({
		revision: n,
		updatedAt: `2026-12-0${n}T10:00:00.000Z`,
		updatedBy,
		policy: platformRunnerPolicy,
	});
	client.setQueryData(
		osQuery.dispatcherHealth.listRunnerPolicyRevisions.infiniteOptions({
			initialPageParam: undefined as number | undefined,
			input: (beforeRevision) => ({ beforeRevision }),
			getNextPageParam: () => undefined,
		}).queryKey,
		{
			pages: [
				{
					revisions: [
						revision(3, jobId),
						revision(2, unknownId),
						revision(1, knownId),
					],
				},
			],
			pageParams: [undefined],
		},
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkActorDirectoryContext.Provider
						value={new Map([[`user:${knownId}`, { name: "Ada Lovelace" }]])}
					>
						<ProviderHistory currentRevision={3} />
					</WorkActorDirectoryContext.Provider>
				</QueryClientProvider>,
			),
		);
		const text = host.textContent ?? "";
		expect(text).toContain("Automatic credit refresh");
		expect(text.match(/Former member/g)).toHaveLength(1);
		expect(text).toContain("Ada Lovelace");
		expect(text).not.toContain(unknownId);
		expect(text).not.toContain(knownId);
		expect(text).not.toContain(jobId);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
