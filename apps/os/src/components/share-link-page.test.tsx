import { act } from "react";
import { createRoot } from "react-dom/client";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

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

vi.mock("@/components/app-runtime-frame", () => ({
	AppRuntimeFrame: (props: { title: string }) => (
		<div data-app-frame>{props.title}</div>
	),
}));

import { ShareLinkPage } from "./share-link-page";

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

async function renderPage(id = ID) {
	window.history.replaceState(null, "", `/s/${id}`);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(<ShareLinkPage id={id} />);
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
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("resumes this tab's session instead of opening the link again", async () => {
	window.sessionStorage.setItem(`tedix.os.share.${ID}`, SESSION);
	window.sessionStorage.setItem(`tedix.os.share.${OTHER_ID}`, "other");
	vi.mocked(fetch).mockResolvedValue(json(opened({ sessionToken: undefined })));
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

it("identifies your file and replaces its contents with restore instructions when archived", async () => {
	await import("./shared-resource-page");
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const base = opened();
	const archived = { ownFile: "archived" };
	vi.mocked(fetch)
		.mockResolvedValueOnce(
			json(
				opened({
					access: "invited",
					ownFile: "active",
					share: { ...base.share, resourceType: "output", access: "invited" },
					resource: {
						type: "output",
						output: { id: "doc", title: "Synthetic document" },
						revision: {
							id: "revision",
							revision: 1,
							content: canonicalizeOutputContent({
								kind: "document",
								blocks: [],
							}),
						},
					},
				}),
			),
		)
		.mockResolvedValueOnce(json(archived))
		.mockResolvedValueOnce(json(archived));
	const container = await renderPage();
	expect(container.textContent).toContain("Your file ·");
	expect(container.textContent).not.toContain("invited by email");

	await act(async () => vi.advanceTimersByTimeAsync(3000));
	expect(container.textContent).toContain("Your file is archived");
	expect(container.textContent).toContain(
		"Files → Archived and choose Restore",
	);
	expect(container.textContent).not.toContain("Synthetic document");
	expect(window.sessionStorage.getItem(`tedix.os.share.${ID}`)).toBeNull();

	const reopened = await renderPage();
	expect(reopened.textContent).toContain("Your file is archived");
	expect(reopened.textContent).not.toContain("You are not invited yet");
});

it("keeps speaker notes out of a public deck reader and presenter after updates and reload", async () => {
	await import("./shared-resource-page");
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const url = "https://example.test/slide";
	const inline = "mailto:crew@example.test";
	const deck = (revision: number, title: string, notes: string) => {
		const base = opened();
		const content = canonicalizeOutputContent({
			kind: "presentation",
			slides: [
				{ title: "Intro", bullets: [] },
				{ title, bullets: [], notes },
			],
		});
		if (content.kind !== "presentation") throw new Error("Expected slides");
		content.deck.slides[1]!.elements[0]!.link = url;
		content.deck.slides[1]!.elements[0]!.text = title.replace(
			/slide$/,
			`[slide](${inline})`,
		);
		return opened({
			share: {
				...base.share,
				resourceType: "output",
				access: "anyone_with_link",
			},
			resource: {
				type: "output",
				output: { id: "slides", title: "Synthetic presentation" },
				revision: {
					id: `rev-${revision}`,
					contentKey: `public-slides-v1:rev-${revision}`,
					revision,
					content,
				},
			},
		});
	};
	const initial = deck(1, "Visible slide", "Synthetic orchid note");
	const updated = deck(2, "Updated slide", "Synthetic violet note");
	// Even an older response holding notes must never render them on this page.
	vi.mocked(fetch)
		.mockResolvedValueOnce(json(initial))
		.mockResolvedValueOnce(json(updated))
		.mockResolvedValueOnce(json(updated));
	const click = async (button: HTMLButtonElement) => {
		await act(async () => button.click());
	};
	const first = await renderPage();
	await click(
		first.querySelector('button[aria-label="Slide 2: Visible slide"]')!,
	);
	expect(first.textContent).toContain("Visible slide");
	expect(first.textContent).not.toContain("Synthetic orchid note");
	expect(first.querySelector(".deck-read-canvas a")?.getAttribute("href")).toBe(
		url,
	);
	expect(
		first.querySelector(`.deck-read-canvas a[href="${inline}"]`)?.textContent,
	).toBe("slide");
	expect(first.querySelector(".deck-read-rail a")).toBeNull();

	await act(async () => vi.advanceTimersByTimeAsync(3000));
	expect(fetch).toHaveBeenLastCalledWith(
		"/api/os-shared/session",
		expect.objectContaining({
			body: JSON.stringify({
				sessionToken: SESSION,
				knownRevisionId: "public-slides-v1:rev-1",
			}),
		}),
	);
	expect(first.textContent).toContain("Updated slide");
	expect(first.textContent).not.toContain("Synthetic violet note");
	await click(first.querySelector('button[aria-label="Present"]')!);
	const presenter = document.querySelector('[aria-label="Presentation mode"]');
	expect(presenter?.textContent).toContain("Updated slide");
	expect(presenter?.textContent).not.toContain("Notes");
	expect(presenter?.querySelector("a")?.getAttribute("href")).toBe(url);
	expect(presenter?.querySelector(`a[href="${inline}"]`)?.textContent).toBe(
		"slide",
	);
	cleanups.pop()?.();

	const reloaded = await renderPage();
	await click(
		reloaded.querySelector('button[aria-label="Slide 2: Updated slide"]')!,
	);
	expect(reloaded.textContent).toContain("Updated slide");
	expect(reloaded.textContent).not.toContain("Synthetic violet note");
});

it("keeps the visitor's session through a lost connection and opens again when back online", async () => {
	await import("./shared-resource-page");
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const updated = opened();
	updated.resource.workspace.name = "Updated room";
	vi.mocked(fetch)
		.mockResolvedValueOnce(json(opened()))
		.mockResolvedValueOnce(new Response(null, { status: 503 }))
		.mockResolvedValueOnce(json(updated))
		.mockRejectedValue(new TypeError("Failed to fetch"));
	const container = await renderPage();
	const advance = (ms: number) =>
		act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
		});

	await advance(3000);
	expect(container.querySelector("h1")?.textContent).toBe("Launch room");
	await advance(3000);
	expect(container.querySelector("h1")?.textContent).toBe("Updated room");
	await advance(6000);
	expect(container.querySelector("h1")?.textContent).toBe("Updated room");
	await advance(3000);
	expect(container.querySelector("h1")).toBeNull();
	expect(
		container.querySelector("[data-share-connection-lost]"),
	).not.toBeNull();
	expect(container.querySelector("[data-share-unavailable]")).toBeNull();
	expect(window.sessionStorage.getItem(`tedix.os.share.${ID}`)).toBe(SESSION);

	// Opening again while still offline must not drop the session either.
	const online = () =>
		act(async () => {
			window.dispatchEvent(new Event("online"));
			for (let tick = 0; tick < 5; tick += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
	await online();
	expect(window.sessionStorage.getItem(`tedix.os.share.${ID}`)).toBe(SESSION);
	vi.mocked(fetch).mockResolvedValue(json(updated));
	await online();
	expect(container.querySelector("h1")?.textContent).toBe("Updated room");
});

it("closes an open app when its link is turned off, but not when the connection drops", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const base = opened();
	const app = opened({
		share: { ...base.share, resourceType: "gadget" },
		resource: {
			type: "gadget",
			gadget: { id: "app-1", name: "Checklist", workspaceId: "workspace-1" },
			revision: { id: "rev", manifest: { entry: "tedix:runtime/v1" } },
			openPath: null,
		},
	});
	vi.mocked(fetch)
		.mockResolvedValueOnce(json(app))
		.mockResolvedValueOnce(
			json({
				session: "app-session",
				expiresAt: 0,
				role: "use",
				revisionId: "rev",
				app: {
					id: "app-1",
					name: "Checklist",
					description: null,
					workspaceId: "workspace-1",
					revision: 1,
					files: { "client.js": "" },
					settings: {},
					grants: [],
				},
			}),
		)
		.mockRejectedValueOnce(new TypeError("Failed to fetch"))
		.mockRejectedValueOnce(new TypeError("Failed to fetch"))
		.mockRejectedValueOnce(new TypeError("Failed to fetch"))
		.mockRejectedValueOnce(new TypeError("Failed to fetch"))
		.mockResolvedValue(new Response(null, { status: 404 }));
	const container = await renderPage();
	expect(container.querySelector("[data-app-frame]")).not.toBeNull();
	await act(async () => vi.advanceTimersByTimeAsync(12_000));
	expect(container.querySelector("[data-app-frame]")).not.toBeNull();
	await act(async () => vi.advanceTimersByTimeAsync(3000));
	expect(container.querySelector("[data-app-frame]")).toBeNull();
	expect(container.querySelector("[data-share-unavailable]")).not.toBeNull();
	expect(window.sessionStorage.getItem(`tedix.os.share.${ID}`)).toBeNull();
});

it("asks for an invited email in the organization's language and keeps a dead link neutral", async () => {
	vi.mocked(fetch).mockImplementation(async (_url, init) =>
		String(init?.body).includes(ID)
			? json({
					needsSignIn: false,
					needsEmailCode: true,
					access: "invited",
					organization: {
						name: "Musterwerk",
						logoUrl: null,
						locale: "de",
						copy: {},
					},
				})
			: json("Share link not found", 404),
	);
	const gate = await renderPage();
	expect(gate.textContent).toContain("Privater Link von Musterwerk");
	expect(document.documentElement.lang).toBe("de");

	const dead = await renderPage(OTHER_ID);
	expect(dead.textContent).toContain("This link doesn't open for you");
	expect(dead.textContent).not.toContain("Musterwerk");
	expect(document.documentElement.lang).toBe(navigator.language);
});
