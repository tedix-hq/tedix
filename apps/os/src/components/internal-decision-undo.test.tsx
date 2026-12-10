import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const reviseCard = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: {
		workInteractions: { reviseCard },
		attention: {},
		workItems: {},
		learningFeedback: {},
		workAgentSessions: {},
	},
}));
import { InternalDecisionUndo } from "./internal-decision-undo";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const target = {
	requestId: "10000000-0000-4000-8000-000000000001",
	expectedRequestVersion: 4,
	expectedRevision: 2,
	restoreRevision: 1,
};
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: QueryClient;

beforeEach(() => reviseCard.mockReset().mockResolvedValue({}));
afterEach(async () => {
	if (root) await act(async () => root.unmount());
	host?.remove();
	client?.clear();
});
async function mount() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<InternalDecisionUndo target={target} />
			</QueryClientProvider>,
		),
	);
}
async function click() {
	await act(async () => {
		host.querySelector<HTMLButtonElement>("button")!.click();
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
}

it("restores the exact revision once and prevents a second undo", async () => {
	await mount();
	await click();
	expect(reviseCard).toHaveBeenCalledExactlyOnceWith(target);
	await click();
	expect(reviseCard).toHaveBeenCalledTimes(1);
});
