import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AgentIdentityStatusApp } from "./agent-identity-status-app";

const reads = vi.hoisted(() => ({
	grants: vi.fn(async () => []),
	projects: vi.fn(async () => ({ data: [] })),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		userSettings: {
			getContext: async () => ({
				organization: { id: "test-org" },
				authority: { role: "admin" },
			}),
		},
		externalAgentIdentity: {
			setPrincipalStatus: vi.fn(),
			disablePrincipal: vi.fn(),
			listPrincipalStatusPage: async () => ({
				items: [
					{ id: "agent", key: "agent", displayName: "Agent", status: "active" },
				],
			}),
			listPrincipals: reads.grants,
		},
		projects: { list: reads.projects },
	},
}));

it.each(["grants", "projects"] as const)(
	"disables Work permissions until a failed %s read is retried successfully",
	async (failedRead) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		reads[failedRead].mockRejectedValueOnce(new Error("Read failed"));
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<AgentIdentityStatusApp organizationId="test-org" />
					</QueryClientProvider>,
				),
			);
			await vi.waitFor(() =>
				expect(host.textContent).toContain(
					"Work permissions could not be loaded",
				),
			);
			const actions = host.querySelector<HTMLElement>(
				'[aria-label="Actions for Agent"]',
			)!;
			await act(async () => {
				actions.dispatchEvent(
					new PointerEvent("pointerdown", { bubbles: true }),
				);
				actions.click();
			});
			const permissions = () =>
				[...document.querySelectorAll('[role="menuitem"]')].find(
					(item) => item.textContent === "Work permissions…",
				);
			expect(permissions()?.getAttribute("aria-disabled")).toBe("true");
			const retry = [...host.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			)!;
			await act(async () => retry.click());
			await vi.waitFor(() => {
				expect(host.textContent).not.toContain(
					"Work permissions could not be loaded",
				);
				expect(permissions()).toBeDefined();
				expect(permissions()?.getAttribute("aria-disabled")).not.toBe("true");
			});
		} finally {
			await act(async () => root.unmount());
			host.remove();
			client.clear();
			vi.unstubAllGlobals();
		}
	},
);
