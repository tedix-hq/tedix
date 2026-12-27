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
		gadget: { id: `work-${role}`, name: role, workspaceId: "work-space" },
		manifest: {
			entry: `tedix:app/${role}`,
			config: presentationGadgetId ? { presentationGadgetId } : {},
		},
		role,
	}) as WorkApp;

state.apps = [workApp("feed"), workApp("deck", "custom-view")];
state.detail = {
	data: {
		gadget: {
			id: "custom-view",
			name: "Custom Work view",
			workspaceId: "work-space",
		},
		currentRevision: {
			id: "custom-revision",
			manifest: { entry: "tedix:runtime/v1" },
		},
	},
	isPending: false,
	isError: false,
};

async function mount(role: "feed" | "deck") {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<WorkRoleApp role={role} />));
	return {
		host,
		cleanup: async () => {
			await act(async () => root.unmount());
			host.remove();
		},
	};
}

const clickButton = (host: HTMLElement, label: string) =>
	act(async () =>
		Array.from(host.querySelectorAll("button"))
			.find((button) => button.textContent === label)!
			.click(),
	);

it("shows the configured presentation and lets the person switch to the organization's standard app", async () => {
	const { host, cleanup } = await mount("deck");
	try {
		expect(host.querySelector('[data-testid="custom-view"]')?.textContent).toBe(
			"Custom Work view",
		);
		expect(host.querySelector("a")?.getAttribute("href")).toBe(
			"/workspace/work-space?workpiece=gadget:custom-view&pane=workpiece",
		);
		await clickButton(host, "Show standard view");
		expect(
			host.querySelector('[data-testid="standard-view"]')?.textContent,
		).toBe("tedix:app/deck");
		await clickButton(host, "Show custom view");
		expect(host.querySelector('[data-testid="custom-view"]')).not.toBeNull();
	} finally {
		await cleanup();
	}
});

it("keeps the built-in view for a role without a presentation gadget", async () => {
	const { host, cleanup } = await mount("feed");
	try {
		expect(host.querySelector('[data-testid="standard-view"]')).not.toBeNull();
		expect(host.textContent).not.toContain("Show standard view");
		expect(host.textContent).not.toContain("Open the app");
	} finally {
		await cleanup();
	}
});
