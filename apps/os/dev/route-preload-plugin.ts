import type { Plugin } from "vite";

/** Pages people open from a link, by path. One that ends in `/` takes every path below it. */
const PAGES = {
	"/chat": "routes/_session/_tenant/chat.tsx",
	"/workspace/": "routes/_session/_chrome-free/workspace_.$workspaceId.tsx",
};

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
				const pages = Object.entries(PAGES).map(([path, route]) => {
					const page = chunks.find((chunk) =>
						chunk.moduleIds.some((id) =>
							id.endsWith(`${route}?tsr-split=component`),
						),
					);
					if (!page) throw new Error(`No page code found for ${route}`);
					return [path, [...collect([page.fileName], start)]];
				});
				return [
					{
						tag: "script",
						injectTo: "head",
						children: `(function(p,m){m.forEach(function(e){if(p===e[0]||(e[0].slice(-1)==="/"&&p.indexOf(e[0])===0))e[1].forEach(function(f){var l=document.createElement("link");if(f.slice(-3)===".js")l.rel="modulepreload";else{l.rel="preload";l.as="style"}l.crossOrigin="";l.setAttribute("fetchpriority","low");l.href="/"+f;document.head.append(l)})})})(location.pathname,${JSON.stringify(pages)})`,
					},
				];
			},
		},
	};
}
