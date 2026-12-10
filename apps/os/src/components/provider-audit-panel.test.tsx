import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ProviderAuditPanel } from "./provider-audit-panel";

const state = vi.hoisted(() => ({
	data: undefined as unknown,
	mutate: vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
	useMutation: () => ({
		data: state.data,
		mutate: state.mutate,
		isPending: false,
		isError: false,
		error: null,
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	providerAuditMutationOptions: () => ({}),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
	if (root) await act(async () => root?.unmount());
	host?.remove();
	state.data = undefined;
	vi.clearAllMocks();
});

async function mount() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root?.render(<ProviderAuditPanel />));
	return host;
}

describe("ProviderAuditPanel", () => {
	it("runs the audit and lists findings", async () => {
		state.data = {
			summary: { total: 2 },
			issues: [
				{
					severity: "critical",
					code: "missing_scope",
					appId: "github",
					message: "Scope repo is not requested",
				},
			],
		};
		const el = await mount();
		const button = [...el.querySelectorAll("button")].find(
			(b) => b.textContent === "Run audit",
		);
		await act(async () => button?.click());
		expect(state.mutate).toHaveBeenCalledTimes(1);
		expect(el.textContent).toContain("Scope repo is not requested");
		expect(el.textContent).not.toContain("No problems found");
	});

	it("shows the clean state when there are no issues", async () => {
		state.data = { summary: { total: 3 }, issues: [] };
		const el = await mount();
		expect(el.textContent).toContain("No problems found");
	});
});
