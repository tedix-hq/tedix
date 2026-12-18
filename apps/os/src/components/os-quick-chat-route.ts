import {
	createPortableRouteAdapter,
	createSameOriginPortableToolCaller,
	type PortableRouteContext,
} from "@tedix/webmcp-core/portable-profile";
import { getPageFocus } from "@/lib/page-focus";

export const portableTool = createSameOriginPortableToolCaller({
	endpoint: "/_tedix/webmcp/portable-call",
	routeScoped: true,
});

export type OsPortableRouteAdapter = ReturnType<
	typeof createPortableRouteAdapter<Record<string, Record<string, unknown>>>
>;

export function createOsPortableRouteAdapter(
	getTarget: () => { context(value: PortableRouteContext): void } | undefined,
): OsPortableRouteAdapter {
	return createPortableRouteAdapter({
		// The loader is replaced by the runtime after its queue drains. Resolve
		// the current API on every navigation, never retain the loader stub.
		target: { context: (context) => getTarget()?.context(context) },
		routes: {},
	});
}

export function publishOsPortableRouteContext(
	adapter: OsPortableRouteAdapter,
	pathname: string,
): PortableRouteContext {
	const { pathname: normalizedPathname, ...context } = withPageFocus(
		osPortableRouteContext(pathname),
	);
	return adapter.setPathname(normalizedPathname, context);
}

/**
 * The item on screen, such as the Decision Deck card, replaces the route's
 * entity so the chat can resolve "this card". Identity only, never content.
 */
function withPageFocus(
	context: PortableRouteContext,
	focus = getPageFocus(),
): PortableRouteContext {
	return focus
		? {
				...context,
				entity: {
					type: focus.type,
					id: focus.id,
					...(focus.label ? { label: focus.label } : {}),
				},
			}
		: context;
}

function decoded(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

// Page identity, not a snapshot of its data. These SDK fields reach the runtime
// even when the portable profile's routeKey is used only for tool selection.
const routeDescriptions: Record<
	string,
	{ title: string; description: string }
> = {
	"workspace-detail": {
		title: "Workspace",
		description: "A workspace's chat and workpiece canvas.",
	},
	"work-item-detail": {
		title: "Work Item",
		description:
			"A selected task’s outcome, runs, supporting records, and history.",
	},
	"run-detail": {
		title: "Run",
		description: "Details of the selected execution run.",
	},
	"output-detail": {
		title: "Document",
		description: "The selected document and its content.",
	},
	"skill-detail": {
		title: "Skill",
		description:
			"The selected skill's definition, versions, runs, or schedule.",
	},
	workspaces: {
		title: "Workspaces",
		description: "Find, create, and reopen workspaces.",
	},
	blueprints: {
		title: "Templates",
		description: "Reusable workspace templates.",
	},
	chat: { title: "Chat", description: "The native OS conversation workbench." },
	outputs: {
		title: "Files",
		description:
			"Documents, sheets, and presentations available in this organization.",
	},
	skills: {
		title: "Skills",
		description: "Instruction and executable skills, flows, and schedules.",
	},
	"api-keys": {
		title: "API keys",
		description: "Organization API key management.",
	},
	connections: {
		title: "Connections",
		description: "Organization connections to external services.",
	},
};

/** Stable host routing contract shared by the widget profile and browser tests. */
export function osPortableRouteContext(pathname: string): PortableRouteContext {
	const path = pathname.split("?", 1)[0] || "/";
	const patterns: Array<readonly [RegExp, string, string, string]> = [
		[
			/^\/workspace\/([^/]+)\/?$/,
			"workspace-detail",
			"workspaceId",
			"workspace",
		],
		[
			/^\/work\/items\/([^/]+)\/?$/,
			"work-item-detail",
			"workItemId",
			"work-item",
		],
		[/^\/work\/runs\/([^/]+)\/?$/, "run-detail", "runId", "run"],
		[/^\/outputs\/([^/]+)\/?$/, "output-detail", "outputId", "output"],
		[/^\/skills\/([^/]+)(?:\/.*)?$/, "skill-detail", "skillId", "skill"],
	];
	for (const [pattern, routeKey, paramName, entityType] of patterns) {
		const match = pattern.exec(path);
		if (!match) continue;
		const id = decoded(match[1] ?? "");
		return {
			pathname: path,
			routeKey,
			...routeDescriptions[routeKey],
			params: { [paramName]: id },
			entity: { type: entityType, id },
		};
	}
	const routeKey =
		path === "/workspaces"
			? "workspaces"
			: path === "/blueprints"
				? "blueprints"
				: path === "/chat"
					? "chat"
					: path === "/outputs"
						? "outputs"
						: path === "/skills"
							? "skills"
							: path === "/admin/api-keys"
								? "api-keys"
								: path === "/admin/connections"
									? "connections"
									: path === "/work" || path.startsWith("/work/")
										? "work"
										: "unmapped";
	return {
		pathname: path,
		routeKey,
		...routeDescriptions[routeKey],
		...(path === "/work" || path === "/work/"
			? {
					title: "Work",
					description: "Your tasks, decisions and recent activity.",
				}
			: {}),
	};
}
