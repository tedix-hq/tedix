// @vitest-environment happy-dom
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-workspaces";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
	apps: [] as { manifest: { navigation?: { sidebar?: string } } }[],
	pending: false,
}));

// The page reads only the app placed on it, never the shared Work app list.
vi.mock("@/lib/use-work-apps", async (importActual) => ({
	...(await importActual<typeof import("@/lib/use-work-apps")>()),
	useWorkApps: () => {
		throw new Error("A sidebar page must not depend on the Work app list");
	},
	useSidebarApp: (page: string) => ({
		app: state.pending
			? undefined
			: state.apps.find((app) => app.manifest.navigation?.sidebar === page),
		pending: state.pending,
		failed: false,
		retry: () => {},
	}),
}));

vi.mock("@/components/workspace-app-renderer", () => ({
	WorkspaceAppRenderer: (props: {
		manifest: OsGadgetManifest;
		workspaceId?: string;
	}) => (
		<output
			data-entry={props.manifest.entry}
			data-workspace={props.workspaceId}
		>
			{JSON.stringify(props.manifest.config)}
		</output>
	),
}));

const { SidebarApp } = await import("./sidebar-app");

const roots: Root[] = [];
afterEach(() => {
	while (roots.length) {
		const root = roots.pop()!;
		act(() => root.unmount());
	}
	state.apps = [];
	state.pending = false;
});

function render(page: "computers" | "usage") {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const container = document.createElement("div");
	const root = createRoot(container);
	roots.push(root);
	act(() =>
		root.render(
			<SidebarApp
				page={page}
				search={{ resourceKey: undefined, full: undefined }}
				onNavigate={() => {}}
			/>,
		),
	);
	return container.querySelector("output");
}

function installed(id: string, manifest: OsGadgetManifest) {
	return {
		gadget: { id, workspaceId: `workspace-${id}` },
		revision: { id: `revision-${id}`, manifest },
		manifest,
		role: null,
	};
}

describe("SidebarApp", () => {
	it("shows the app the organization placed on the page", () => {
		state.apps = [
			installed("usage", {
				entry: "tedix:app/usage",
				capabilities: [],
				navigation: { sidebar: "usage" },
			}),
			installed("computers", {
				entry: "tedix:app/computers",
				capabilities: [],
				navigation: { sidebar: "computers" },
				config: { version: 1, sections: ["computers"] },
			}),
		];
		const output = render("computers");
		expect(output?.dataset.workspace).toBe("workspace-computers");
		expect(output?.textContent).toContain('"sections":["computers"]');
	});

	it("falls back to the built-in app only once the app list has loaded", () => {
		state.pending = true;
		expect(render("computers")).toBeNull();
		state.pending = false;
		const output = render("computers");
		expect(output?.dataset.entry).toBe("tedix:app/computers");
		expect(output?.dataset.workspace).toBeUndefined();
	});
});
