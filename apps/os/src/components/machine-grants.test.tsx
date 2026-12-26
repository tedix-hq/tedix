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
			revokeGrant: vi.fn(async () => ({})),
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
			'form input[type="checkbox"]',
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

it("switches assigned-task work on and off for one tedi on one Mac", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const grant = {
		grantId: "00000000-0000-4000-8000-000000000001",
		machine: "Studio",
		tediId: "current",
		tool: "attempt_checkout" as const,
		command: null,
		folder: null,
		rule: "attempt_checkout",
		grantedBy: "owner",
		createdAt: "2026-12-25T00:00:00.000Z",
		expiresAt: "2027-01-24T00:00:00.000Z",
		revokedAt: null,
		active: true,
	};
	const toggle = () =>
		host.querySelector<HTMLElement>('[role="switch"][aria-label^="Let "]')!;
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MachineGrantsPanel machine="Studio" tediId="current" />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() =>
			expect(toggle().getAttribute("aria-checked")).toBe("false"),
		);
		vi.mocked(osApi.machines.createGrant).mockClear();
		vi.mocked(osApi.machines.listGrants).mockResolvedValue({ grants: [grant] });
		await act(async () => toggle().click());
		expect(osApi.machines.createGrant).toHaveBeenCalledExactlyOnceWith({
			machine: "Studio",
			tediId: "current",
			tool: "attempt_checkout",
			durationMinutes: 43_200,
		});
		await vi.waitFor(() =>
			expect(toggle().getAttribute("aria-checked")).toBe("true"),
		);
		// It is a switch, not one more row in the list of grants.
		expect(host.textContent).toContain("No permissions yet.");
		await act(async () => toggle().click());
		expect(osApi.machines.revokeGrant).toHaveBeenCalledExactlyOnceWith({
			grantId: grant.grantId,
		});
	} finally {
		act(() => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
