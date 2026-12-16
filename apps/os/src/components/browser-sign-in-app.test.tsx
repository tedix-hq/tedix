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
}));

vi.mock("@/lib/api", () => ({
	osApi: { tediApprovals: { endBrowserLoginSession: mocks.endSession } },
}));

vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		tediApprovals: {
			getBrowserLoginSession: {
				queryOptions: ({ input }: { input: { tediId: string } }) => ({
					queryKey: ["browser-login", input.tediId],
					queryFn: () => mocks.getSession(input),
				}),
			},
		},
		members: {
			listMembers: {
				queryOptions: () => ({
					queryKey: ["members"],
					queryFn: () => ({ data: [] }),
				}),
			},
		},
	},
}));

vi.mock("@/lib/use-tedi-names", () => ({ useTediName: () => "Scout" }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: undefined }),
}));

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
					<BrowserSignInApp config={{ tediId: "tedi-1" } as never} />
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
		expect(mocks.endSession).toHaveBeenCalledWith({ tediId: "tedi-1" });
		expect(host.textContent).toContain("Sign-in ended.");
	} finally {
		act(() => root.unmount());
		host.remove();
	}
});
