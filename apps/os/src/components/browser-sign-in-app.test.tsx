import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { BrowserSignInApp } from "./browser-sign-in-app";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	endSession: vi.fn(),
	listMembers: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		tediApprovals: {
			getBrowserLoginSession: mocks.getSession,
			endBrowserLoginSession: mocks.endSession,
		},
		members: { listMembers: mocks.listMembers },
	},
}));

vi.mock("@/lib/use-tedi-names", () => ({ useTediName: () => "Scout" }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { organization: { id: "org-1" } } }),
}));

const config = {
	version: 1,
	tediId: "11111111-1111-4111-8111-111111111111",
} as const;

const button = (label: string) =>
	Array.from(document.querySelectorAll("button")).find(
		(b) => b.textContent?.trim() === label,
	);

it("shows a skeleton while checking and ends the session only after confirmation", async () => {
	let resolveSession: (value: unknown) => void = () => {};
	mocks.getSession.mockReturnValue(
		new Promise((resolve) => {
			resolveSession = resolve;
		}),
	);
	mocks.endSession.mockResolvedValue({});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)));
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<BrowserSignInApp config={config} />
				</QueryClientProvider>,
			);
		});
		expect(host.textContent).not.toContain("Checking the browser sign-in");
		expect(host.querySelector('[data-slot="skeleton"]')).not.toBeNull();

		await act(async () =>
			resolveSession({
				login: {
					principal: null,
					siteHosts: ["example.com"],
					approvedAt: "2026-12-01T10:00:00.000Z",
					expiresAt: "2026-12-02T10:00:00.000Z",
					reason: null,
				},
			}),
		);
		await settle();

		await act(async () => button("End session")?.click());
		await settle();
		expect(document.body.textContent).toContain("End this browser sign-in?");
		await act(async () => button("Cancel")?.click());
		await settle();
		expect(mocks.endSession).not.toHaveBeenCalled();

		await act(async () => button("End session")?.click());
		await settle();
		const confirm = Array.from(
			document.querySelectorAll('[role="alertdialog"] button'),
		).find((b) => b.textContent?.trim() === "End session") as
			| HTMLButtonElement
			| undefined;
		await act(async () => confirm?.click());
		await settle();
		expect(mocks.endSession).toHaveBeenCalledWith({ tediId: config.tediId });
		expect(host.textContent).toContain("Sign-in ended.");
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});

it.each([
	{ lookupFails: false, label: "Ada Later" },
	{ lookupFails: true, label: "Unknown approver" },
])(
	"shows $label after looking past the first 100 members",
	async ({ lookupFails, label }) => {
		mocks.getSession.mockResolvedValue({
			login: {
				principal: "descope-101",
				siteHosts: ["example.com"],
				approvedAt: "2026-12-01T10:00:00.000Z",
				expiresAt: "2026-12-02T10:00:00.000Z",
				reason: null,
			},
		});
		mocks.listMembers.mockReset().mockResolvedValueOnce({
			data: Array.from({ length: 100 }, (_, index) => ({
				userId: `user-${index}`,
				descopeUserId: `descope-${index}`,
			})),
			pagination: { offset: 0, limit: 100, total: 101, hasMore: true },
		});
		if (lookupFails) {
			mocks.listMembers.mockRejectedValueOnce(
				new Error("Member lookup failed"),
			);
		} else {
			mocks.listMembers.mockResolvedValueOnce({
				data: [
					{ userId: "user-101", descopeUserId: "descope-101", name: label },
				],
				pagination: { offset: 100, limit: 100, total: 101, hasMore: false },
			});
		}
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const host = document.createElement("div");
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<BrowserSignInApp config={config} />
					</QueryClientProvider>,
				);
			});
			await vi.waitFor(async () => {
				await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
				expect(host.querySelector("dt + dd")?.textContent).toBe(label);
			});
			expect(
				mocks.listMembers.mock.calls.map(([input]) => input.offset),
			).toEqual([0, 100]);
		} finally {
			act(() => root.unmount());
		}
	},
);
