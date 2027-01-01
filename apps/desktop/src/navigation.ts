import { isNativeThread } from "@tedix/api-contract/utils/session-destinations";
export const isOsHost = (host: string): boolean =>
	/^([a-z0-9-]+\.)?os\.tedix\.dev$/.test(host);

/** Tedix pages where a person is signed in and approves what agents may do. */
export const isTedixSignInHost = (host: string): boolean =>
	isOsHost(host.replace(/\.$/, "")) || /^auth\.tedix\.dev\.?$/.test(host);

export function isOsPage(url: string): boolean {
	const target = URL.parse(url);
	return target?.protocol === "https:" && isOsHost(target.host);
}

/** The Organizations list after sign-in. No organization is open on this host. */
export const isOrganizationsHost = (url: string): boolean =>
	URL.parse(url)?.host === "os.tedix.dev";

/** Return to the chat without replaying a file, panel, or sign-in action. */
export function browserChatDestination(url: string): URL | undefined {
	const safe = reopenableOsPage(url);
	if (!safe) return;
	const page = new URL(safe);
	const conversation = page.searchParams.get("conversation");
	if (!conversation) return;
	const workspace = page.searchParams.get("workspace");
	page.search = "";
	page.searchParams.set("conversation", conversation);
	if (workspace) page.searchParams.set("workspace", workspace);
	return page;
}

/** A main-window destination to keep across launches, without sign-in data. */
export function reopenableOsPage(url: string): string | undefined {
	const page = URL.parse(url);
	if (!page || !isOsPage(url) || page.username || page.password) return;
	const { pathname, origin } = page;
	const search = new URLSearchParams();
	const keys =
		pathname === "/chat"
			? ["conversation", "workspace"]
			: /^\/workspace\/[^/]+\/?$/.test(pathname)
				? [
						"conversation",
						"chatFile",
						"workpiece",
						"workpieces",
						"pane",
						"view",
						"focus",
						"workView",
						"workProject",
					]
				: [];
	if (
		!keys.length &&
		pathname !== "/" &&
		!/^\/(?:workspaces|work|outputs|account\/settings)(?:\/|$)/.test(pathname)
	)
		return;
	for (const key of keys) {
		const value = page.searchParams.get(key);
		if (value) search.set(key, value);
	}
	return `${origin}${pathname}${search.size ? `?${search}` : ""}`;
}

/**
 * The one page the OS view opens as a window of its own: a single chat.
 * `allowed` says which pages count; the workspace on this Mac has its own rule.
 */
export function isChatPopOut(
	url: string,
	opener: string,
	allowed = isOsPage,
): boolean {
	return isChatPage(url, opener, "1", allowed);
}

/**
 * The blank window a Tedix page opens to show the speaker's notes. The page
 * asks for it by this name; every other blank window stays refused.
 */
export function isSpeakerWindow(
	{ url, frameName }: { url: string; frameName: string },
	opener: string,
	allowed = isOsPage,
): boolean {
	return (
		frameName.startsWith("tedix-speaker-") &&
		(url === "" || url === "about:blank") &&
		allowed(opener)
	);
}

/** The page to show in the main window when a chat's own window asks. */
export function chatReturnPage(
	url: string,
	from: string,
	allowed = isOsPage,
): string | undefined {
	const chat = URL.parse(url)?.searchParams.get("conversation");
	if (!chat || !isChatPage(url, from, "back", allowed)) return;
	return `${new URL(url).origin}/chat?conversation=${encodeURIComponent(chat)}`;
}

/** Whether both addresses are this chat, in the same organization. */
export function showsChat(page: string, chat: string): boolean {
	const open = URL.parse(page);
	const wanted = URL.parse(chat);
	return (
		!!open &&
		open.origin === wanted?.origin &&
		open.pathname === "/chat" &&
		open.searchParams.get("conversation") ===
			wanted.searchParams.get("conversation")
	);
}

function isChatPage(
	url: string,
	opener: string,
	popout: string,
	allowed: (url: string) => boolean,
): boolean {
	const target = URL.parse(url);
	return (
		!!target &&
		allowed(url) &&
		target.origin === URL.parse(opener)?.origin &&
		target.pathname === "/chat" &&
		target.searchParams.get("popout") === popout
	);
}

/** Never replay a sign-in handoff or carry its query into the browser. */
export function recoveryPage(url: string): string | undefined {
	const page = URL.parse(url);
	if (!page || !isOsPage(url) || page.username || page.password) return;
	const path = /^\/(?:chat|workspaces?|work|account\/settings)(?:\/|$)/.test(
		page.pathname,
	)
		? page.pathname
		: "/chat";
	return `${page.origin}${path}`;
}

export function isDesktopOauthHandoff(url: string, from: string): boolean {
	const target = URL.parse(url);
	return (
		isOsPage(url) &&
		target?.origin === URL.parse(from)?.origin &&
		target?.pathname === "/oauth/desktop" &&
		!target.search &&
		target.hash.startsWith("#authorize=")
	);
}

export function mainPageAllowed(url: string): boolean {
	const target = URL.parse(url);
	return (
		isOsPage(url) ||
		(target?.protocol === "https:" && target.host === "auth.tedix.dev")
	);
}

const WORK_ITEM_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ORGANIZATION_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The Tedix OS page a `tedix://work` link names, or nothing. `tedix open`
 * sends `tedix://work?item=<uuid>` or `tedix://work?run=<id>`, with
 * `&org=<slug>` for the organization; without it the page opens at `origin`.
 */
export function workLinkPage(
	link: string,
	protocol: string,
	origin?: string,
): string | undefined {
	const target = URL.parse(link);
	if (target?.protocol !== `${protocol}:` || target.host !== "work") return;
	if (target.pathname && target.pathname !== "/") return;
	const item = target.searchParams.get("item");
	const run = target.searchParams.get("run");
	const org = target.searchParams.get("org");
	const path =
		item && !run && WORK_ITEM_ID.test(item)
			? `/work/items/${item}`
			: run && !item && RUN_ID.test(run)
				? `/work/runs/${run}`
				: undefined;
	if (!path || (org !== null && !ORGANIZATION_SLUG.test(org))) return;
	const page = URL.parse(path, org ? `https://${org}.os.tedix.dev` : origin);
	return page && isOsPage(page.href) ? page.href : undefined;
}

/** Only navigation to a session, never prompts, pairing or arbitrary protocols. */
export function isSessionHandoff(url: string, opener: string) {
	return isOsPage(opener) && isNativeThread(url);
}
