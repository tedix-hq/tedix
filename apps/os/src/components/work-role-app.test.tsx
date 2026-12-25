import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	buildWorkView,
	workSourceManifest,
} from "@tedix/api-contract/assets/work-view-blueprint";
import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { appRuntimeCodeQueryOptions } from "@/lib/query-options/workspace-apps";
import { defaultWorkApps } from "@/lib/use-work-apps";
import { WorkRoleApp } from "./work-role-app";

const mocks = vi.hoisted(() => ({
	apps: vi.fn(),
	authority: vi.fn(),
	revise: vi.fn(),
}));
vi.mock("@/lib/use-work-apps", async (load) => ({
	...(await load<typeof import("@/lib/use-work-apps")>()),
	useWorkApps: mocks.apps,
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: mocks.authority() } }),
}));
vi.mock("./configured-app", () => ({ ConfiguredApp: () => null }));
vi.mock("@/lib/api", async (load) => {
	const actual = await load<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "osWorkspaces"
					? new Proxy(actual.osApi.osWorkspaces, {
							get: (workspace, namespace) =>
								namespace === "gadgets"
									? new Proxy(workspace.gadgets, {
											get: (gadgets, operation) =>
												operation === "revise"
													? mocks.revise
													: Reflect.get(gadgets, operation),
										})
									: Reflect.get(workspace, namespace),
						})
					: Reflect.get(target, key),
		}),
	};
});

it("hides organization customization from members with author access", async () => {
	mocks.apps.mockReturnValue({
		apps: [{ role: "feed", manifest: defaultWorkApps.feed }],
	});
	mocks.authority.mockReturnValue({ permissions: ["os:read", "os:author"] });
	const host = document.createElement("div");
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => root.render(<WorkRoleApp role="feed" />));
		expect(
			[...host.querySelectorAll("button")].some(
				(button) => button.textContent?.trim() === "Customize",
			),
		).toBe(false);
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

it.each([
	{ role: "feed", setting: { pageSize: 5 } },
	{ role: "deck", setting: { cardLayout: "compact" } },
] as const)(
	"saves the organization $role setting without replacing the installed files or other settings",
	async ({ role, setting }) => {
		const { manifest } = buildWorkView({
			...defaultWorkApps[role],
			navigation: { work: role },
		})!;
		const files = { "client.js": "// Organization-specific client" };
		const creator = {
			organizationId: "test-org",
			createdByKind: "user",
			createdById: "test-admin",
			createdAt: "2026-01-01",
		} as const;
		const gadget: OsGadget = {
			...creator,
			id: crypto.randomUUID(),
			workspaceId: crypto.randomUUID(),
			name: "Work app",
			status: "active",
			description: null,
			currentRevisionId: crypto.randomUUID(),
			sourceBlueprintRevisionId: null,
			updatedAt: creator.createdAt,
		};
		const revision: OsGadgetRevision = {
			...creator,
			id: gadget.currentRevisionId!,
			gadgetId: gadget.id,
			revision: 3,
			manifest,
			sourceArtifactRef: null,
		};
		const view = {
			gadget,
			revision,
			manifest: workSourceManifest(manifest),
			role,
		};
		mocks.apps.mockReturnValue({
			apps: [view],
			pending: false,
			failed: false,
			truncated: false,
			retry: vi.fn(),
		});
		mocks.revise.mockReset().mockResolvedValue({ gadget, revision });
		const client = new QueryClient();
		client.setQueryData(
			appRuntimeCodeQueryOptions(gadget.workspaceId, gadget.id, revision.id)
				.queryKey,
			{
				code: {
					files,
					revisionId: revision.id,
					revision: revision.revision,
					filesSha256: "0".repeat(64),
					codeLength: files["client.js"].length,
					createdAt: revision.createdAt,
				},
			},
		);

		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const button = (label: string) =>
			[...document.querySelectorAll("button")].find(
				(item) => item.textContent?.trim() === label,
			);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		try {
			mocks.authority.mockReturnValue({
				permissions: ["os:admin", "os:author"],
			});
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<WorkRoleApp role={role} />
					</QueryClientProvider>,
				),
			);
			await act(async () => button("Customize")!.click());
			if (role === "feed") {
				const input = document.querySelector<HTMLInputElement>(
					'input[type="number"]',
				)!;
				await act(async () => {
					Object.getOwnPropertyDescriptor(
						HTMLInputElement.prototype,
						"value",
					)!.set!.call(input, "5");
					input.dispatchEvent(new Event("input", { bubbles: true }));
				});
			} else {
				await act(async () => button("Compact")!.click());
			}
			await act(async () => button("Save")!.click());
			expect(mocks.revise).toHaveBeenCalledExactlyOnceWith({
				workspaceId: gadget.workspaceId,
				gadgetId: gadget.id,
				expectedRevision: 3,
				files,
				manifest: expect.anything(),
			});
			const saved = mocks.revise.mock.calls[0]![0].manifest;
			expect(saved).toMatchObject(manifest);
			expect(workSourceManifest(saved).config).toMatchObject(setting);
		} finally {
			await act(async () => root.unmount());
			host.remove();
			client.clear();
			vi.unstubAllGlobals();
		}
	},
);
