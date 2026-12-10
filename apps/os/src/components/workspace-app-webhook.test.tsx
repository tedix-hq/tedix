import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { listTriggers, triggerWebhook } = vi.hoisted(() => ({
	listTriggers: vi.fn(),
	triggerWebhook: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { osAppRuntime: { triggerWebhook, setTriggerEnabled: vi.fn() } },
	osChatMutationApi: {},
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osAppRuntime: {
			listTriggers: {
				queryOptions: () => ({
					queryKey: ["listTriggers"],
					queryFn: listTriggers,
				}),
				key: () => ["listTriggers"],
			},
			triggerWebhook: {
				queryOptions: ({ input }: { input: unknown }) => ({
					queryKey: ["triggerWebhook", input],
					queryFn: () => triggerWebhook(input),
				}),
			},
		},
	},
	canvasGadgetDetailQueryOptions: vi.fn(),
	workspaceResourcesQueryOptions: vi.fn(),
}));

import { WorkspaceAppTriggers } from "./workspace-app-connections";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function mount() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceAppTriggers workspaceId="w" gadgetId="g" />
			</QueryClientProvider>,
		);
	});
	for (let i = 0; i < 3; i++)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
	return { host, root };
}

afterEach(() => {
	document.body.innerHTML = "";
	vi.clearAllMocks();
});

describe("webhook triggers in automatic runs", () => {
	it("shows the address to a builder and the secret only after Reveal", async () => {
		listTriggers.mockResolvedValue({
			items: [
				{
					trigger: { id: "inbound", kind: "webhook" },
					enabled: true,
					lastRunAt: null,
				},
			],
		});
		triggerWebhook.mockResolvedValue({
			url: "https://api.example.test/hooks/abc",
			secret: "whsec_test_secret",
		});
		const { host, root } = await mount();
		expect(triggerWebhook).toHaveBeenCalledWith({
			workspaceId: "w",
			gadgetId: "g",
			triggerId: "inbound",
		});
		expect(host.textContent).toContain("Webhook address");
		expect(host.innerHTML).toContain("https://api.example.test/hooks/abc");
		expect(host.innerHTML).not.toContain("whsec_test_secret");
		const reveal = [...host.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Reveal signing secret"),
		);
		await act(async () => reveal?.click());
		expect(host.innerHTML).toContain("whsec_test_secret");
		expect(host.textContent).toContain("X-Tedix-Signature");
		expect(host.textContent).toContain("rename");
		act(() => root.unmount());
	});

	it("tells a non-builder the list is for builders only", async () => {
		listTriggers.mockRejectedValue({ code: "FORBIDDEN", message: "no" });
		const { host, root } = await mount();
		expect(host.textContent).toContain("builders only");
		expect(triggerWebhook).not.toHaveBeenCalled();
		act(() => root.unmount());
	});
});
