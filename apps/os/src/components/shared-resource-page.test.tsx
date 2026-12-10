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
	vi.useRealTimers();
	window.sessionStorage.clear();
	vi.stubGlobal("fetch", vi.fn());
	// The page rechecks an open session every 3s; only the revocation test
	// drives that poll, with fake timers.
	vi.stubGlobal("setInterval", vi.fn());
});

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("SharedResourcePage", () => {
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
		vi.useFakeTimers();
		vi.mocked(fetch)
			.mockResolvedValueOnce(
				new Response(JSON.stringify(payload()), { status: 200 }),
			)
			.mockResolvedValueOnce(new Response("not found", { status: 404 }));
		window.history.replaceState(null, "", `/shared#token=${TOKEN}`);
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		await act(async () => {
			root.render(<SharedResourcePage />);
			await vi.runOnlyPendingTimersAsync();
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3000);
		});
		expect(container.querySelector("[data-widget]")).toBeNull();
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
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
