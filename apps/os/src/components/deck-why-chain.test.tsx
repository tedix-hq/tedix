import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { DeckWhyChain } from "./deck-why-chain";
import {
	GITHUB_CARD_ID,
	GITHUB_DECISION_CONTEXT,
} from "../../dev/decision-graph-fixture";

const { getContext } = vi.hoisted(() => ({ getContext: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { decisionGraph: { getContext } } }));

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: QueryClient;
afterEach(async () => {
	await act(async () => root?.unmount());
	client?.clear();
	host?.remove();
	vi.resetAllMocks();
});

async function mount() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<DeckWhyChain cardId={GITHUB_CARD_ID} />
			</QueryClientProvider>,
		),
	);
}

async function settle() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
}

it("keeps unsafe evidence references out of links and encodes record ids", async () => {
	const data = structuredClone(GITHUB_DECISION_CONTEXT);
	data.context.chain[1]!.edge.evidenceRef = "javascript:alert(1)";
	data.context.chain[2]!.node.id = "report/with?query#fragment";
	getContext.mockResolvedValue(data);
	await mount();
	await settle();
	await act(async () => host.querySelector("button")!.click());
	expect(host.querySelectorAll('[href^="javascript:"]')).toHaveLength(0);
	expect(
		host.querySelector('a[href="/outputs/report%2Fwith%3Fquery%23fragment"]'),
	).not.toBeNull();
});
