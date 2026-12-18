import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { GuestAppPage } from "./guest-app-page";
import { readShareLinkSession } from "@/lib/share-link-session";

it("redeems a legacy fragment once and hands its session to the permanent share page", async () => {
	const publicId = "AbCdEfGhIjKlMnOpQrStUv";
	const sessionToken = "b".repeat(43);
	const fetch = vi.fn(async () =>
		Response.json({
			sessionToken,
			share: { publicId, slug: "launch-room" },
		}),
	);
	vi.stubGlobal("fetch", fetch);
	vi.stubGlobal("matchMedia", () => ({
		matches: false,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
	}));
	const originalUrl = window.location.href;
	window.history.replaceState(null, "", "/guest#token=legacy-secret");
	const root = createRoot(document.createElement("div"));

	try {
		await act(async () => {
			root.render(
				<StrictMode>
					<GuestAppPage />
				</StrictMode>,
			);
		});

		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			"/api/os-shared/redeem",
			expect.objectContaining({
				credentials: "omit",
				body: JSON.stringify({ token: "legacy-secret" }),
			}),
		);
		expect(window.location.pathname).toBe(`/s/${publicId}/launch-room`);
		expect(window.location.hash).toBe("");
		expect(readShareLinkSession(publicId)).toBe(sessionToken);
	} finally {
		act(() => root.unmount());
		window.history.replaceState(null, "", originalUrl);
		window.sessionStorage.clear();
		vi.unstubAllGlobals();
	}
});
