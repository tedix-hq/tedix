import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { WorkApp } from "@/lib/use-work-apps";
import { WorkRoleApp } from "./work-role-app";

const state = vi.hoisted(() => ({
	apps: [] as WorkApp[],
	detail: {
		data: undefined as
			| {
					gadget: { id: string; name: string; workspaceId: string };
					currentRevision: {
						id: string;
						manifest: { entry: string };
					} | null;
			  }
			| undefined,
		isPending: false,
		isError: false,
	},
}));

vi.mock("@tanstack/react-query", () => ({
	useQuery: () => state.detail,
}));
vi.mock("@/lib/use-work-apps", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/use-work-apps")>()),
	useWorkApps: () => ({
		apps: state.apps,
		pending: false,
		failed: false,
		truncated: false,
		retry: () => {},
	}),
}));
vi.mock("@/components/configured-app", () => ({
	ConfiguredApp: ({ lookup }: { lookup: { installed?: WorkApp } }) => (
		<div data-testid="standard-view">
			{lookup.installed?.manifest.entry ?? "built-in"}
		</div>
	),
}));
vi.mock("@/components/kumo/button", () => ({
	Button: ({
		children,
		onClick,
	}: {
		children: ReactNode;
		onClick: () => void;
	}) => <button onClick={onClick}>{children}</button>,
}));
vi.mock("@/components/kumo/link", () => ({
	Link: ({ children, href }: { children: ReactNode; href: string }) => (
		<a href={href}>{children}</a>
	),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: undefined }),
}));
vi.mock("@/components/loading-area", () => ({
	LoadingArea: () => <div>Loading</div>,
}));
vi.mock("./app-runtime-panel", () => ({
	AppRuntimePreview: ({ gadget }: { gadget: { name: string } }) => (
		<div data-testid="custom-view">{gadget.name}</div>
	),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const workApp = (role: "feed" | "deck", presentationGadgetId?: string) =>
	({
		gadget: {
			id: `work-${role}`,
			name: role,
			workspaceId: "work-space",
		},
		revision: {
			id: `work-${role}-revision`,
			manifest: {
				entry: `tedix:app/${role === "feed" ? "activity-feed" : "decision-deck"}`,
			},
		},
		manifest: {
			entry: `tedix:app/${role === "feed" ? "activity-feed" : "decision-deck"}`,
			config: presentationGadgetId ? { presentationGadgetId } : {},
		},
		role,
	}) as WorkApp;

const customGadget = (entry = "tedix:runtime/v1") => ({
	gadget: {
		id: "custom-view",
		name: "Custom Work view",
		workspaceId: "work-space",
	},
	currentRevision: { id: "custom-revision", manifest: { entry } },
});

async function mount(role: "feed" | "deck") {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<WorkRoleApp role={role} />));
	return {
		host,
		root,
		cleanup: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

it("renders the configured presentation in Activity and Decisions with standard-view and gadget actions", async () => {
	for (const role of ["feed", "deck"] as const) {
		state.apps = [workApp(role, "custom-view")];
		state.detail = {
			data: customGadget(),
			isPending: false,
			isError: false,
		};
		const mounted = await mount(role);
		try {
			expect(
				mounted.host.querySelector('[data-testid="custom-view"]')?.textContent,
			).toBe("Custom Work view");
			expect(mounted.host.querySelector("a")?.getAttribute("href")).toBe(
				"/workspace/work-space?workpiece=gadget:custom-view&pane=workpiece",
			);
			const showStandard = Array.from(
				mounted.host.querySelectorAll("button"),
			).find((button) => button.textContent === "Show standard view")!;
			await act(async () => showStandard.click());
			expect(
				mounted.host.querySelector('[data-testid="standard-view"]'),
			).not.toBeNull();
			expect(
				mounted.host.querySelector('[data-testid="standard-view"]')
					?.textContent,
			).toBe(
				`tedix:app/${role === "feed" ? "activity-feed" : "decision-deck"}`,
			);
			const showCustom = Array.from(
				mounted.host.querySelectorAll("button"),
			).find((button) => button.textContent === "Show custom view")!;
			await act(async () => showCustom.click());
			expect(
				mounted.host.querySelector('[data-testid="custom-view"]'),
			).not.toBeNull();
		} finally {
			await mounted.cleanup();
		}
	}
});

it("keeps the built-in view when no presentation gadget is configured", async () => {
	state.apps = [workApp("feed")];
	const mounted = await mount("feed");
	try {
		expect(
			mounted.host.querySelector('[data-testid="standard-view"]'),
		).not.toBeNull();
		expect(mounted.host.textContent).not.toContain("Show standard view");
		expect(mounted.host.textContent).not.toContain("Open gadget");
	} finally {
		await mounted.cleanup();
	}
});
