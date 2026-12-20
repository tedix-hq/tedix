import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { GuestAppScreen } from "./guest-app-screen";
import type { GuestPageState } from "./guest-app-state";

vi.mock("@/components/app-runtime-frame", () => ({
	AppRuntimeFrame: ({ title }: { title: string }) => <iframe title={title} />,
}));

it("opens the guest app after the visitor submits their name", async () => {
	const initialState: GuestPageState = {
		status: "identify",
		sessionToken: "guest-session",
		share: { share: { note: null, policyReason: null } },
		app: {
			session: "app-session",
			expiresAt: 0,
			role: "use",
			revisionId: "revision-1",
			app: {
				id: "app-1",
				name: "Launch checklist",
				description: null,
				workspaceId: "workspace-1",
				revision: 1,
				files: { "client.js": "" },
				settings: {},
				grants: [],
			},
		},
	};
	const fetch = vi.fn(async () => Response.json(initialState.app));
	const forget = vi.fn();
	function Screen() {
		const [state, setState] = useState<GuestPageState>(initialState);
		return <GuestAppScreen state={state} setState={setState} forget={forget} />;
	}

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const originalLang = document.documentElement.lang;
	const storageKey = "tedix.os.guest.name.v1";
	const originalName = window.sessionStorage.getItem(storageKey);
	vi.stubGlobal("fetch", fetch);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		act(() => root.render(<Screen />));
		const input = container.querySelector("input");
		const submit = container.querySelector<HTMLButtonElement>(
			'button[type="submit"]',
		);
		expect(input).not.toBeNull();
		expect(submit?.disabled).toBe(true);
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, "  Alex Guest  ");
			input?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(submit?.disabled).toBe(false);
		await act(async () => submit?.click());

		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			"/api/os-shared/app/open",
			expect.objectContaining({
				body: JSON.stringify({
					sessionToken: "guest-session",
					guestName: "Alex Guest",
				}),
			}),
		);
		expect(container.querySelector("iframe")?.title).toBe("Launch checklist");
		expect(container.querySelector("form")).toBeNull();
		expect(forget).not.toHaveBeenCalled();
	} finally {
		act(() => root.unmount());
		container.remove();
		document.documentElement.lang = originalLang;
		if (originalName === null) window.sessionStorage.removeItem(storageKey);
		else window.sessionStorage.setItem(storageKey, originalName);
		vi.unstubAllGlobals();
	}
});
