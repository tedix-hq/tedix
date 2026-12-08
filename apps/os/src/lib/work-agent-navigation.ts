import {
	AgentsConfigSchema,
	OfficeConfigSchema,
} from "@tedix/api-contract/schemas/os-session-apps";
import { selectedWorkApp, workHomeSearch } from "./work-home-search";
import { workCapacitySearch } from "./work-route-search";

type WorkApp = {
	gadget: { id: string };
	manifest: { entry?: string; config?: unknown };
};
export type AgentTab = {
	id: "office" | "agents" | "runners" | "capacity" | "budgets";
	label: string;
	href: string;
	active: boolean;
};

function href(path: string, search: Record<string, unknown>) {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(search))
		if (value !== undefined) params.set(key, String(value));
	return params.size ? `${path}?${params}` : path;
}

export function workAgentNavigation(
	apps: readonly WorkApp[],
	pathname: string,
	search: Record<string, unknown>,
) {
	const path = pathname.replace(/\/$/, "");
	const selected =
		typeof search.app === "string"
			? selectedWorkApp(apps, search.app)
			: undefined;
	const tabs: AgentTab[] = [];
	for (const [id, label, schema] of [
		["office", "Needs you", OfficeConfigSchema],
		["agents", "Sessions", AgentsConfigSchema],
	] as const) {
		const entry = `tedix:app/${id}`;
		const app =
			selected?.manifest.entry === entry &&
			schema.safeParse(selected.manifest.config).success
				? selected
				: apps.find(
						(app) =>
							app.manifest.entry === entry &&
							schema.safeParse(app.manifest.config).success,
					);
		if (!app) continue;
		const active = path === "/work" && selected?.gadget.id === app.gadget.id;
		tabs.push({
			id,
			label,
			active,
			href: href(
				"/work",
				active ? workHomeSearch(search) : { app: app.gadget.id },
			),
		});
	}
	const onCapacityPath = path === "/work/capacity";
	const capacitySearch = onCapacityPath
		? workCapacitySearch(search)
		: undefined;
	const runners = onCapacityPath && capacitySearch?.view === "runners";
	const budgets = capacitySearch?.view === "budgets";
	const capacity = onCapacityPath && !runners && !budgets;
	tabs.push(
		{
			id: "runners",
			label: "Runners",
			active: runners,
			href: "/work/capacity?view=runners",
		},
		{
			id: "capacity",
			label: "Capacity",
			active: capacity,
			href: capacity ? href(path, capacitySearch!) : "/work/capacity",
		},
		{
			id: "budgets",
			label: "Budgets",
			active: budgets,
			href: budgets
				? href(path, capacitySearch!)
				: "/work/capacity?view=budgets",
		},
	);
	return {
		tabs,
		active: tabs.some((tab) => tab.active),
		href:
			tabs.find((tab) => tab.active)?.href ??
			tabs.find((tab) => tab.id === "agents")?.href ??
			tabs[0]!.href,
	};
}
