import type { Plugin } from "vite";

const SHELL = "routes/_session/_tenant.tsx?tsr-split=component";

/**
 * Pages people open from a link: a pattern for the path and query, and the
 * modules that page shows first. An address can match more than one.
 */
const PAGES: [address: string, modules: string[]][] = [
	[
		"^/(\\?|$)",
		[SHELL, "routes/_session/_tenant/index.tsx?tsr-split=component"],
	],
	[
		"^/chat(\\?|$)",
		[SHELL, "routes/_session/_tenant/chat.tsx?tsr-split=component"],
	],
	[
		"^/work/?(\\?|$)",
		[SHELL, "routes/_session/_tenant/work.index.tsx?tsr-split=component"],
	],
	[
		"^/work/items/",
		[
			SHELL,
			"routes/_session/_tenant/work.items.$workItemId.tsx?tsr-split=component",
		],
	],
	[
		"^/workspace/",
		[
			"routes/_session/_chrome-free/workspace_.$workspaceId.tsx?tsr-split=component",
			"components/canvas-page.tsx",
		],
	],
	["^/workspace/.*[?&]workpiece=", ["components/canvas-doc-panel.tsx"]],
	["^/workspace/(?!.*[?&]workpiece=)", ["components/workspace-chat.tsx"]],
];

/**
 * Lets the browser fetch a page's own code beside the start code. Without it
 * the page's code is only asked for once the start code has run and the
 * sign-in is confirmed. It is fetched, not run, so nothing starts earlier.
 */
export function routePreloadPlugin(): Plugin {
	return {
		name: "tedix-route-preload",
		apply: "build",
		transformIndexHtml: {
			order: "post",
			handler(html, { bundle }) {
				if (!bundle) return html;
				const chunks = Object.values(bundle).filter(
					(file) => file.type === "chunk",
				);
				const collect = (from: string[], known = new Set<string>()) => {
					const files = new Set(known);
					const visit = (name: string) => {
						const chunk = bundle[name];
						if (files.has(name) || chunk?.type !== "chunk") return;
						files.add(name);
						for (const css of chunk.viteMetadata?.importedCss ?? [])
							files.add(css);
						chunk.imports.forEach(visit);
					};
					from.forEach(visit);
					return new Set([...files].filter((name) => !known.has(name)));
				};
				const start = collect(
					chunks.filter(({ isEntry }) => isEntry).map((c) => c.fileName),
				);
				const pages = PAGES.map(([address, modules]) => {
					const files = modules.map((module) => {
						const file = chunks.find((chunk) =>
							chunk.moduleIds.some((id) => id.endsWith(`/src/${module}`)),
						);
						if (!file) throw new Error(`No page code found for ${module}`);
						return file.fileName;
					});
					return [address, [...collect(files, start)]];
				});
				return [
					{
						tag: "script",
						injectTo: "head",
						children: `(function(u,m){var d={};m.forEach(function(e){if(new RegExp(e[0]).test(u))e[1].forEach(function(f){if(d[f])return;d[f]=1;var l=document.createElement("link");if(f.slice(-3)===".js")l.rel="modulepreload";else{l.rel="preload";l.as="style"}l.crossOrigin="";l.setAttribute("fetchpriority","low");l.href="/"+f;document.head.append(l)})})})(location.pathname+location.search,${JSON.stringify(pages)})`,
					},
				];
			},
		},
	};
}
