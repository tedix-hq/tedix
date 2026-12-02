import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

vi.mock("@/lib/api", () => ({
	osApi: {
		osShares: { reviews: { get: async () => ({ batch: null, feedback: [] }) } },
	},
}));

vi.mock("@/components/widget-frame", () => ({
	WidgetFrame: (props: { title: string }) => (
		<div data-widget>{props.title}</div>
	),
}));

// The sandboxed frame needs a real browser; the page around it is what is tested.
vi.mock("@/components/app-runtime-frame", () => ({
	AppRuntimeFrame: (props: { title: string }) => (
		<div data-app-frame>{props.title}</div>
	),
}));

import { keepShownContent, ShareLinkPage } from "./share-link-page";

const ID = "AbCdEfGhIjKlMnOpQrStUv";
const OTHER_ID = "ZyXwVuTsRqPoNmLkJiHgFe";
const SESSION = "b".repeat(43);

function opened(overrides: Record<string, unknown> = {}) {
	return {
		organization: { name: "Acme Fictional", logoUrl: null },
		access: "anyone_with_link",
		share: {
			id: "share-1",
			resourceType: "workspace",
			role: "use",
			effectiveRole: "use",
			revisionMode: "living",
			note: null,
			expiresAt: null,
			policyReason: null,
		},
		resource: {
			type: "workspace",
			workspace: { id: "workspace-1", name: "Launch room", description: null },
			gadgets: [],
			openPath: null,
		},
		sessionToken: SESSION,
		...overrides,
	};
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

const cleanups: Array<() => void> = [];

async function renderPage(id = ID, url = `/s/${id}`, strict = false) {
	window.history.replaceState(null, "", url);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => {
		const page = <ShareLinkPage id={id} />;
		root.render(strict ? <StrictMode>{page}</StrictMode> : page);
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

beforeEach(() => {
	window.sessionStorage.clear();
	vi.stubGlobal("fetch", vi.fn());
	vi.stubGlobal(
		"matchMedia",
		vi.fn(() => ({
			matches: false,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		})),
	);
});

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("keepShownContent", () => {
	const shown = {
		type: "output" as const,
		output: {
			id: "out-1",
			workspaceId: null,
			title: "Deck",
			kind: "presentation",
		},
		revision: {
			id: "rev-1",
			revision: 1,
			content: { kind: "presentation", slides: [] },
		},
		openPath: null,
	} as unknown as Parameters<typeof keepShownContent>[1];
	const refresh = (revision: Record<string, unknown>) =>
		({
			needsSignIn: false,
			resource: { type: "output", output: {}, revision },
		}) as unknown as Parameters<typeof keepShownContent>[0];

	it("keeps the body on screen when the server says the file is unchanged", () => {
		const kept = keepShownContent(
			refresh({ id: "rev-1", revision: 1, unchanged: true }),
			shown,
		);
		expect(
			(kept.resource as { revision: { content: unknown } }).revision.content,
		).toEqual({ kind: "presentation", slides: [] });
	});

	it("takes a new version as sent", () => {
		const next = refresh({
			id: "rev-2",
			revision: 2,
			content: { kind: "presentation", slides: [{}] },
		});
		expect(keepShownContent(next, shown)).toBe(next);
	});
});

describe("ShareLinkPage", () => {
	it("opens a link for anyone and keeps its session under the link id", async () => {
		vi.mocked(fetch).mockResolvedValue(json(opened()));
		const container = await renderPage();
		expect(fetch).toHaveBeenCalledWith(
			"/api/os-shared/open",
			expect.objectContaining({ body: JSON.stringify({ id: ID }) }),
		);
		expect(window.sessionStorage.getItem(`tedix.os.share.${ID}`)).toBe(SESSION);
		await vi.waitFor(
			async () => {
				await act(async () => {});
				expect(container.querySelector("h1")?.textContent).toBe("Launch room");
			},
			{ timeout: 5000 },
		);
		expect(container.textContent).toContain("no sign-in needed");
		const toggle = container.querySelector(
			"[data-share-bar-tools] [data-app-theme]",
		) as HTMLButtonElement | null;
		expect(toggle).not.toBeNull();
		expect(document.documentElement.dataset.mode).toBe("light");
		await act(async () => {
			toggle?.click();
		});
		expect(document.documentElement.dataset.mode).toBe("dark");
	});

	it.each([
		{ role: "use", access: "anyone_with_link", refused: "ended-session" },
		{ role: "edit", access: "invited", refused: null },
	] as const)(
		"opens the $role app once after resolving the $access link",
		async ({ role, access, refused }) => {
			if (refused) {
				window.sessionStorage.setItem(`tedix.os.share.${ID}`, refused);
				vi.mocked(fetch).mockResolvedValueOnce(json("gone", 404));
			}
			vi.mocked(fetch).mockImplementation(async (input) =>
				String(input) === "/api/os-shared/app/open"
					? json({
							session: "app-session",
							expiresAt: Math.floor(Date.now() / 1000) + 60,
							role,
							revisionId: "rev-1",
							verifiedEmail: "ada@visitor.example.test",
							app: {
								id: "app-1",
								name: "Launch deck",
								description: null,
								workspaceId: "workspace-1",
								revision: 1,
								client: "export default function mount() {}",
								settings: {},
								grants: [],
							},
						})
					: json(
							opened({
								access,
								share: {
									id: "share-1",
									resourceType: "gadget",
									role,
									effectiveRole: role,
									revisionMode: "living",
									note: null,
									expiresAt: null,
									policyReason: null,
								},
								resource: {
									type: "gadget",
									gadget: {
										id: "app-1",
										workspaceId: "workspace-1",
										name: "Launch deck",
										description: null,
									},
									revision: {
										id: "rev-1",
										revision: 1,
										manifest: { entry: "tedix:runtime/v1" },
									},
									openPath: null,
								},
							}),
						),
			);
			const container = await renderPage(ID, `/s/${ID}`, true);
			expect(
				vi
					.mocked(fetch)
					.mock.calls.map(([path, request]) => [
						path,
						JSON.parse(String(request?.body)),
					]),
			).toEqual([
				...(refused
					? [["/api/os-shared/session", { sessionToken: refused }]]
					: []),
				["/api/os-shared/open", { id: ID }],
				["/api/os-shared/app/open", { sessionToken: SESSION }],
			]);
			expect(window.sessionStorage.getItem(`tedix.os.share.${ID}`)).toBe(
				SESSION,
			);
			expect(container.querySelector("[data-guest-app]")).not.toBeNull();
			expect(
				container.querySelector("[data-guest-bar-tools]")?.textContent,
			).toContain(role === "edit" ? "Can edit" : "Can use");
			expect(
				container.querySelector("[data-guest-bar-tools] [data-app-theme]"),
			).not.toBeNull();
		},
	);

	it("resumes this tab's session instead of opening the link again", async () => {
		window.sessionStorage.setItem(`tedix.os.share.${ID}`, SESSION);
		window.sessionStorage.setItem(`tedix.os.share.${OTHER_ID}`, "other");
		vi.mocked(fetch).mockResolvedValue(
			json(opened({ sessionToken: undefined })),
		);
		await renderPage();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch).toHaveBeenCalledWith(
			"/api/os-shared/session",
			expect.objectContaining({
				body: JSON.stringify({ sessionToken: SESSION }),
			}),
		);
		// Another link's session in the same tab is untouched.
		expect(window.sessionStorage.getItem(`tedix.os.share.${OTHER_ID}`)).toBe(
			"other",
		);
	});

	it("opens the link again when its stored session has ended", async () => {
		window.sessionStorage.setItem(`tedix.os.share.${ID}`, "ended-session");
		vi.mocked(fetch)
			.mockResolvedValueOnce(json("gone", 404))
			.mockResolvedValueOnce(json(opened()));
		const container = await renderPage();
		expect(vi.mocked(fetch).mock.calls.map((call) => call[0])).toEqual([
			"/api/os-shared/session",
			"/api/os-shared/open",
		]);
		expect(window.sessionStorage.getItem(`tedix.os.share.${ID}`)).toBe(SESSION);
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(container.textContent).toContain("Launch room");
		});
	});

	it("sends a signed-out visitor to sign in and back to the same link", async () => {
		const assign = vi.fn();
		vi.spyOn(window, "location", "get").mockReturnValue({
			...window.location,
			href: `${window.location.origin}/s/${ID}`,
			assign,
		} as Location);
		vi.mocked(fetch).mockResolvedValue(
			json({ ...opened({ sessionToken: undefined }), needsSignIn: true }),
		);
		await renderPage();
		expect(assign).toHaveBeenCalledWith(`/s/${ID}?sign-in`);
	});

	it("says the account has no access when sign-in did not help", async () => {
		vi.mocked(fetch).mockResolvedValue(
			json({ ...opened({ sessionToken: undefined }), needsSignIn: true }),
		);
		const container = await renderPage(ID, `/s/${ID}?sign-in`);
		expect(window.location.search).toBe("");
		expect(container.textContent).toContain("Your account doesn't have access");
	});

	it("refuses a malformed id without asking the server", async () => {
		const container = await renderPage("not-a-link");
		expect(fetch).not.toHaveBeenCalled();
		expect(container.querySelector("[data-share-unavailable]")).not.toBeNull();
	});
});

it("opens an invited link with an email code and keeps the verified share session", async () => {
	vi.mocked(fetch).mockImplementation(async (path) => {
		if (path === "/api/os-shared/open")
			return json({
				access: "invited",
				needsEmailCode: true,
				needsSignIn: false,
			});
		if (path === "/api/os-shared/email/request")
			return json({ message: "If this email is invited, we sent a code" });
		if (path === "/api/os-shared/email/verify")
			return json(opened({ access: "invited" }));
		return json(opened({ access: "invited" }));
	});
	const container = await renderPage();
	expect(container.textContent).toContain("Enter your email");
	const input = container.querySelector(
		'input[type="email"]',
	) as HTMLInputElement;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(input, "guest@example.test");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => {
		container
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	expect(container.textContent).toContain(
		"If this email is invited, we sent a code",
	);
	expect(fetch).toHaveBeenCalledWith(
		"/api/os-shared/email/request",
		expect.objectContaining({
			body: JSON.stringify({ id: ID, email: "guest@example.test" }),
		}),
	);
	const code = container.querySelector(
		'input[autocomplete="one-time-code"]',
	) as HTMLInputElement;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)!.set!.call(code, "123456");
		code.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => {
		container
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(fetch).toHaveBeenCalledWith(
		"/api/os-shared/email/verify",
		expect.objectContaining({
			body: JSON.stringify({
				id: ID,
				email: "guest@example.test",
				code: "123456",
			}),
		}),
	);
	expect(window.sessionStorage.getItem(`tedix.os.share.${ID}`)).toBe(SESSION);
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(container.textContent).toContain("Launch room");
	});
});
