import { act } from "react";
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
	WidgetFrame: (props: {
		appSlug: string;
		resourceUri: string;
		title: string;
	}) => (
		<div data-widget={`${props.appSlug}:${props.resourceUri}`}>
			{props.title}
		</div>
	),
}));

import { SharedResourcePage } from "./shared-resource-page";

const TOKEN = "a".repeat(43);
const SESSION = "b".repeat(43);

function payload() {
	return {
		organization: {
			name: "Example",
			logoUrl: "https://images.example.test/org.png",
		},
		share: {
			id: "share-1",
			resourceType: "gadget",
			role: "use",
			effectiveRole: "use",
			revisionMode: "living",
			note: "Review launch metrics",
			expiresAt: null,
			policyReason: null,
		},
		resource: {
			type: "gadget",
			gadget: {
				id: "gadget-1",
				workspaceId: "workspace-1",
				name: "Launch dashboard",
				description: "Interactive launch view",
			},
			revision: {
				id: "revision-1",
				revision: 3,
				manifest: { entry: "ui://widgets/mcp-app/tedix/r/launch.html" },
			},
			openPath: null,
		},
		sessionToken: SESSION,
	};
}

const cleanups: Array<() => void> = [];

async function renderPage() {
	window.history.replaceState(null, "", `/shared#token=${TOKEN}`);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(<SharedResourcePage />);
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
});

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("SharedResourcePage", () => {
	it("shows a labeled loading area while redemption is pending", async () => {
		vi.mocked(fetch).mockImplementationOnce(() => new Promise(() => {}));

		const container = await renderPage();
		expect(
			container.querySelector('[role="status"][aria-label="Opening share"]'),
		).not.toBeNull();
		expect(container.textContent).not.toContain("Opening share");
	});

	it("redeems the token from the fragment and keeps it out of the address and storage", async () => {
		vi.mocked(fetch).mockResolvedValue(
			new Response(JSON.stringify(payload()), { status: 200 }),
		);
		const container = await renderPage();
		expect(window.location.hash).toBe("");
		expect(Object.values(window.sessionStorage).join()).not.toContain(TOKEN);
		expect(fetch).toHaveBeenCalledWith(
			"/api/os-shared/redeem",
			expect.objectContaining({ body: JSON.stringify({ token: TOKEN }) }),
		);
		expect(container.querySelector("[data-widget]")).not.toBeNull();
	});

	it("replaces an already-open resource when the live session is revoked", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		vi.mocked(fetch)
			.mockResolvedValueOnce(
				new Response(JSON.stringify(payload()), { status: 200 }),
			)
			.mockResolvedValueOnce(new Response("not found", { status: 404 }));
		const container = await renderPage();
		expect(container.querySelector("[data-widget]")).not.toBeNull();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3000);
		});
		expect(container.textContent).toContain(
			"This share is no longer available",
		);
	});

	it("skips a pending refresh, keeps the share open on 503 and recovers on the next tick", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const failedRefresh = Promise.withResolvers<Response>();
		const updated = payload();
		updated.resource.gadget.name = "Updated dashboard";
		vi.mocked(fetch)
			.mockResolvedValueOnce(Response.json(payload()))
			.mockReturnValueOnce(failedRefresh.promise)
			.mockResolvedValueOnce(Response.json(updated));
		const container = await renderPage();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(6000);
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch).toHaveBeenLastCalledWith(
			"/api/os-shared/session",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);

		await act(async () => {
			failedRefresh.resolve(new Response(null, { status: 503 }));
		});
		expect(container.querySelector("h1")?.textContent).toBe("Launch dashboard");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3000);
		});
		expect(container.querySelector("h1")?.textContent).toBe(
			"Updated dashboard",
		);
	});

	it("pauses refreshes while hidden and refreshes once on return", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		vi.mocked(fetch).mockImplementation(async () => Response.json(payload()));
		await renderPage();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(8999);
		});
		expect(fetch).toHaveBeenCalledTimes(1);

		await act(async () => {
			hidden.mockReturnValue(false);
			document.dispatchEvent(new Event("visibilitychange"));
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch).toHaveBeenLastCalledWith(
			"/api/os-shared/session",
			expect.objectContaining({
				body: JSON.stringify({ sessionToken: SESSION }),
			}),
		);

		cleanups.pop()?.();
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(3000);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("ignores a late response from the old share after a new fragment is opened", async () => {
		let resolveOld: (response: Response) => void = () => {};
		vi.mocked(fetch).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveOld = resolve;
				}),
		);
		const container = await renderPage();
		vi.mocked(fetch).mockResolvedValueOnce(
			new Response("revoked", { status: 404 }),
		);
		await act(async () => {
			window.history.replaceState(null, "", `/shared#token=${"d".repeat(43)}`);
			window.dispatchEvent(new HashChangeEvent("hashchange"));
			await new Promise((resolve) => setTimeout(resolve, 0));
			resolveOld(new Response(JSON.stringify(payload()), { status: 200 }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(container.querySelector("[data-widget]")).toBeNull();
	});
});
