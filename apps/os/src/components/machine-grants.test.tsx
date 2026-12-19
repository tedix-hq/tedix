import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { MachineGrantsPanel } from "./machine-grants";

vi.mock("@/lib/api", () => ({
	osApi: {
		machines: {
			list: vi.fn(async () => ({ machines: [] })),
			listGrants: vi.fn(async () => ({ grants: [] })),
			createGrant: vi.fn(async () => ({ grants: [] })),
		},
	},
}));
vi.mock("@/lib/use-tedi-names", () => ({
	useActiveTedis: () => [],
	useTediNames: () => ({}),
}));

it("submits only the checked profile permissions for the tedi on screen", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const render = (tediId: string) =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MachineGrantsPanel machine="Studio" tediId={tediId} />
				</QueryClientProvider>,
			),
		);
	try {
		await render("previous");
		await render("current");
		expect(host.textContent).toContain("Routine inspection");
		const checks = host.querySelectorAll<HTMLInputElement>(
			'input[type="checkbox"]',
		);
		expect(checks).toHaveLength(4);
		await act(async () => checks[0]!.click());
		await act(async () =>
			host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
		);
		expect(osApi.machines.createGrant).toHaveBeenCalledExactlyOnceWith({
			machine: "Studio",
			tediId: "current",
			profileRevision: "routine-inspection.v1",
			selectedRules: [
				"git status --short",
				"git rev-parse HEAD",
				"tedix -w connect work --help",
			],
			durationMinutes: 120,
		});
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
