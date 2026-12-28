import type { FileRoutesByFullPath } from "@/routeTree.gen";
import type { OsSidebarPage } from "@tedix/api-contract/schemas/os-gadgets";

interface MarkdownTreeNode {
	type: string;
	value?: string;
	url?: string;
	children?: MarkdownTreeNode[];
}

/**
 * An app path written in prose, "/workspaces" or "(/work/items/42)": at the
 * start, after a space or an opening parenthesis, and with no file
 * extension, so "and/or" and "/src/main.ts" stay text.
 */
const APP_PATH =
	/(^|[\s(])(\/[a-z][\w-]*(?:\/[\w-]+)*\/?)(?=$|[\s),;:!?]|\.(?!\w))/giu;

type FirstSegment<Path> = Path extends `/${infer Segment}/${string}`
	? Segment
	: Path extends `/${infer Segment}`
		? Segment
		: never;

/**
 * First segments of the app's own routes: "work" for "/work/items/$id", plus
 * the sidebar pages one route serves, such as "computers".
 */
type AppRouteSegment =
	| Exclude<FirstSegment<keyof FileRoutesByFullPath>, "" | `$${string}`>
	| OsSidebarPage;

/**
 * Only a path under one of the app's routes becomes a link, so
 * "/tmp/report" or "/Users/me" stay text. `satisfies` keeps this list in
 * step with the generated route tree: a new or removed route fails the build.
 */
const APP_ROUTE_SEGMENTS = new Set(
	Object.keys({
		account: true,
		admin: true,
		apps: true,
		audit: true,
		blueprint: true,
		blueprints: true,
		brain: true,
		chat: true,
		cli: true,
		computers: true,
		"desktop-sign-in": true,
		explore: true,
		guest: true,
		"guest-chat": true,
		inbox: true,
		install: true,
		invite: true,
		login: true,
		oauth: true,
		outputs: true,
		s: true,
		shared: true,
		sites: true,
		skills: true,
		team: true,
		usage: true,
		widget: true,
		work: true,
		workspace: true,
		workspaces: true,
	} satisfies Record<AppRouteSegment, true>),
);

/** Whether `path` ("/work/items/42") starts with one of the app's routes. */
function isAppRoutePath(path: string): boolean {
	return APP_ROUTE_SEGMENTS.has(path.split("/")[1] ?? "");
}

/** Nodes whose text is never turned into a link. */
const NO_APP_PATHS = new Set([
	"link",
	"linkReference",
	"definition",
	"inlineCode",
	"code",
]);

function linkAppPaths(node: MarkdownTreeNode): void {
	if (NO_APP_PATHS.has(node.type) || !node.children) return;
	node.children = node.children.flatMap((child) => {
		if (child.type !== "text" || !child.value) {
			linkAppPaths(child);
			return [child];
		}
		const parts: MarkdownTreeNode[] = [];
		let last = 0;
		for (const match of child.value.matchAll(APP_PATH)) {
			const start = match.index + match[1]!.length;
			const path = match[2]!;
			// "/skill <slug>" asks for a skill; it is not a page.
			if (path === "/skill" || !isAppRoutePath(path)) continue;
			if (start > last)
				parts.push({ type: "text", value: child.value.slice(last, start) });
			parts.push({
				type: "link",
				url: path,
				children: [{ type: "text", value: path }],
			});
			last = start + path.length;
		}
		if (parts.length === 0) return [child];
		if (last < child.value.length)
			parts.push({ type: "text", value: child.value.slice(last) });
		return parts;
	});
}

/** Turns app paths in prose into links; bare web addresses come from GFM. */
export function remarkAppPaths() {
	return (tree: MarkdownTreeNode) => linkAppPaths(tree);
}

function unescapeCodeText(node: MarkdownTreeNode): void {
	if ((node.type === "code" || node.type === "inlineCode") && node.value) {
		node.value = node.value.replaceAll("&lt;", "<").replaceAll("&gt;", ">");
	}
	node.children?.forEach(unescapeCodeText);
}

/**
 * `sanitizeUntrustedMarkdown` escapes every angle bracket, and Markdown does
 * not decode character references inside code, so `a < b` in a fence would
 * read `a &lt; b`. Code text is rendered as text (React or the highlighter
 * escapes it), so the brackets go back.
 */
export function remarkCodeText() {
	return (tree: MarkdownTreeNode) => unescapeCodeText(tree);
}

// Factory run errors and step names remain fenced in tool results for the
// model. Hide those delimiters if the model quotes them in a table cell.
const FACTORY_RUN_FENCE =
	/<<<external_factory_run_(?:error|step)>>>[ \t]*|[ \t]*<<<end_external_factory_run_(?:error|step)>>>/g;

export function remarkFactoryRunTable() {
	const visit = (node: MarkdownTreeNode, inCell = false): void => {
		if (inCell && (node.type === "text" || node.type === "inlineCode")) {
			node.value = node.value?.replace(FACTORY_RUN_FENCE, "");
		}
		for (const child of node.children ?? []) {
			visit(child, inCell || node.type === "tableCell");
		}
	};
	return (tree: MarkdownTreeNode) => visit(tree);
}

/** Shows each new line in prose as a line, the way the author wrote it. */
export function remarkLineBreaks() {
	const visit = (node: MarkdownTreeNode): void => {
		node.children = node.children?.flatMap((child) => {
			if (child.type !== "text" || !child.value?.includes("\n")) {
				visit(child);
				return [child];
			}
			return child.value
				.split("\n")
				.flatMap((value, index) => [
					...(index ? [{ type: "break" }] : []),
					...(value ? [{ type: "text", value }] : []),
				]);
		});
	};
	return (tree: MarkdownTreeNode) => visit(tree);
}
