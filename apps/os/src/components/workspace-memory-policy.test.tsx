import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	MEMORY_POLICY_DEFAULTS,
	type MemoryPolicyView,
} from "@tedix/api-contract/schemas/memory-policy";
import { expect, it, vi } from "vite-plus/test";

import { osQuery } from "@/lib/os-query-options";
import { WorkspaceMemoryPolicy } from "./workspace-memory-policy";

const workspaceId = "00000000-0000-4000-8000-000000000001";

function button(label: string) {
	const match = Array.from(document.querySelectorAll("button")).find(
		(element) => element.textContent?.trim() === label,
	);
	if (!match) throw new Error(`Missing button: ${label}`);
	return match;
}

it("shows where each value comes from, resets a field to inherit and restores a revision", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const sent: Array<{ url: string; body: unknown }> = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			if (request.url.includes("readMemoryPolicy"))
				return Response.json({ json: view });
			sent.push({
				url: request.url,
				body: JSON.parse((await request.text()) || "null"),
			});
			return Response.json({ json: {} });
		}),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	const view: MemoryPolicyView = {
		defaults: MEMORY_POLICY_DEFAULTS,
		effective: { ...MEMORY_POLICY_DEFAULTS, retentionDays: 30, digestDays: 3 },
		sources: Object.fromEntries(
			Object.keys(MEMORY_POLICY_DEFAULTS).map((field) => [
				field,
				field === "retentionDays"
					? ["organization"]
					: field === "digestDays"
						? ["workspace"]
						: ["platform"],
			]),
		) as MemoryPolicyView["sources"],
		layers: [
			{
				layer: "organization",
				scopeId: "org-1",
				revision: 1,
				overrides: { retentionDays: 30 },
				canEdit: false,
				history: [],
			},
			{
				layer: "workspace",
				scopeId: workspaceId,
				revision: 2,
				overrides: { digestDays: 3 },
				canEdit: true,
				history: [
					{
						revisionId: "rev-2",
						revision: 2,
						overrides: { digestDays: 3 },
						changeSummary: null,
						rollbackOfRevisionId: null,
						createdBy: "member-robin",
						createdAt: "2026-12-18T10:00:00.000Z",
					},
					{
						revisionId: "rev-1",
						revision: 1,
						overrides: {},
						changeSummary: "First",
						rollbackOfRevisionId: null,
						createdBy: "member-robin",
						createdAt: "2026-12-17T10:00:00.000Z",
					},
				],
			},
		],
	};
	client.setQueryData(
		osQuery.osWorkspaces.workspaces.readMemoryPolicy.queryKey({
			input: { workspaceId },
		}),
		view,
	);
	client.setQueryData(osQuery.tedis.list.queryKey({ input: { limit: 100 } }), {
		data: [],
	} as never);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceMemoryPolicy workspaceId={workspaceId} />
				</QueryClientProvider>,
			);
		});
		expect(host.textContent).toContain("30 · Organization");
		expect(host.textContent).toContain("3 · This workspace");
		expect(host.textContent).toContain("40 · Platform default");

		await act(async () => button("Reset to inherited").click());
		await act(async () => button("Save as revision 3").click());
		await vi.waitFor(() => expect(sent).toHaveLength(1));
		expect(sent[0]!.url).toContain("saveMemoryPolicy");
		expect(JSON.stringify(sent[0]!.body)).toContain(
			JSON.stringify({
				workspaceId,
				layer: "workspace",
				expectedRevision: 2,
				overrides: {},
			}),
		);

		await act(async () => button("Restore revision 1").click());
		await vi.waitFor(() =>
			expect(sent.some(({ url }) => url.includes("rollbackMemoryPolicy"))).toBe(
				true,
			),
		);
		expect(JSON.stringify(sent.at(-1)!.body)).toContain('"revisionId":"rev-1"');
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
