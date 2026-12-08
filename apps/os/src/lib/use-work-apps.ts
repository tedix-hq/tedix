import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { useQuery } from "@tanstack/react-query";
import { AGENT_USAGE_ENTRY } from "@tedix/api-contract/schemas/billing";
import { COMPUTERS_ENTRY } from "@tedix/api-contract/schemas/os-session-apps";
import { workRefreshOptions } from "@/lib/work-refresh";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-workspaces";
import { workAppsQueryOptions } from "@/lib/os-query-options";

export const defaultWorkApps = {
	feed: {
		entry: "tedix:app/activity-feed",
		capabilities: [],
		config: { version: 1, scope: "organization", projects: [] },
	},
	deck: {
		entry: "tedix:app/decision-deck",
		capabilities: [],
		config: { version: 1, gamification: false },
	},
} satisfies Record<"feed" | "deck", OsGadgetManifest>;

export type SidebarAppPage = "computers" | "usage";

/** What a sidebar page shows when the organization has not installed its own app. */
export const defaultSidebarApps = {
	computers: {
		entry: COMPUTERS_ENTRY,
		capabilities: [],
		config: { version: 1 },
	},
	usage: {
		entry: AGENT_USAGE_ENTRY,
		capabilities: [],
		config: { period: "7d" },
	},
} satisfies Record<SidebarAppPage, OsGadgetManifest>;

function workAppRole(manifest: OsGadgetManifest): "feed" | "deck" | null {
	if (manifest.navigation?.work) return manifest.navigation.work;
	if (!manifest.navigation?.board) return null;
	if (manifest.entry === "tedix:app/activity-feed") return "feed";
	if (manifest.entry === "tedix:app/decision-deck") return "deck";
	return null;
}

/** One viewer-scoped read replaces workspace → list → revision waterfalls. */
export function useWorkApps() {
	const query = useQuery({ ...workAppsQueryOptions(), ...workRefreshOptions });
	const apps = (query.data?.items ?? [])
		.map((data) => {
			const manifest = workSourceManifest(data.currentRevision.manifest);
			return {
				gadget: data.gadget,
				revision: data.currentRevision,
				manifest,
				role: workAppRole(manifest),
			};
		})
		.sort(
			(a, b) =>
				Number(Boolean(workViewRole(b.revision.manifest))) -
				Number(Boolean(workViewRole(a.revision.manifest))),
		);
	return {
		apps,
		pending: query.isPending,
		failed: query.isError,
		truncated: Boolean(query.data?.truncated),
		retry: () => {
			void query.refetch();
		},
	};
}
