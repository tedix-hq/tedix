import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { useQuery } from "@tanstack/react-query";
import { AGENT_USAGE_ENTRY } from "@tedix/api-contract/schemas/billing-agent-usage";
import {
	AGENTS_ENTRY,
	COMPUTERS_ENTRY,
} from "@tedix/api-contract/schemas/os-session-apps";
import { workRefreshOptions } from "@/lib/work-refresh";
import type {
	OsGadget,
	OsGadgetManifest,
	OsGadgetRevision,
	OsSidebarPage,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	installedAppQueryOptions,
	sidebarAppQueryOptions,
	workAppsQueryOptions,
} from "@/lib/query-options/workspace-apps";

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
		config: { period: "7d" as const },
	},
} satisfies Record<OsSidebarPage, OsGadgetManifest>;

/** What Chat's Sessions shows when the viewer has no Agents app of their own. */
export const defaultSessionsApp: OsGadgetManifest = {
	entry: AGENTS_ENTRY,
	capabilities: [],
	config: { version: 1 },
};

function workAppRole(manifest: OsGadgetManifest): "feed" | "deck" | null {
	return manifest.navigation?.work ?? null;
}

function workApp(data: {
	gadget: OsGadget;
	currentRevision: OsGadgetRevision;
}) {
	const manifest = workSourceManifest(data.currentRevision.manifest);
	return {
		gadget: data.gadget,
		revision: data.currentRevision,
		manifest,
		role: workAppRole(manifest),
	};
}

export type WorkApp = ReturnType<typeof workApp>;

export function useInstalledApp(entry: string, enabled: boolean) {
	const query = useQuery({ ...installedAppQueryOptions(entry), enabled });
	const item = query.data?.items[0];
	return {
		installed: item ? workApp(item) : undefined,
		complete: query.isSuccess,
		pending: query.isPending,
		retry: () => void query.refetch(),
	};
}

/** One viewer-scoped read replaces workspace → list → revision waterfalls. */
export function useWorkApps(organizationOnly = true) {
	const query = useQuery({
		...workAppsQueryOptions(organizationOnly),
		...workRefreshOptions,
	});
	const apps = (query.data?.items ?? [])
		.map(workApp)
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

/**
 * The app the organization placed on one sidebar page, looked up by that
 * page so the length of the Work app list never hides it.
 */
export function useSidebarApp(page: OsSidebarPage) {
	const query = useQuery({
		...sidebarAppQueryOptions(page),
		...workRefreshOptions,
	});
	const item = query.data?.items[0];
	return {
		app: item ? workApp(item) : undefined,
		pending: query.isPending,
		failed: query.isError,
		retry: () => {
			void query.refetch();
		},
	};
}
