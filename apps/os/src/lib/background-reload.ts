/**
 * Move a window nobody is looking at to the newest version. Every check that
 * is unsure says no: then the "newer version" notice waits for the person.
 */
import { useEffect } from "react";
import { openOverlays } from "@/lib/keyboard";
import { hasUnsavedOsInput } from "@/lib/reload-safety";

const HIDDEN_FOR_MS = 30 * 60_000;
const CHECK_MS = 5 * 60_000;
/** Many versions go live in a day; a window need not load each of them. */
const RELOAD_GAP_MS = 4 * 60 * 60_000;
const LAST_RELOAD_KEY = "tedix-os-background-reload";

const holds = new Set<() => boolean>();

/** Keep this page while `active()` says it holds what a reload would lose. */
export function holdReload(active: () => boolean = () => true): () => void {
	holds.add(active);
	return () => holds.delete(active);
}

export function useReloadHold(active: boolean): void {
	useEffect(() => (active ? holdReload() : undefined), [active]);
}

/** Whether a reload now would go unseen and lose nothing. */
export function canReloadUnseen(): boolean {
	const root = document.documentElement;
	return (
		document.hidden &&
		// Only the signed-in screens: sign-in, consent and shared pages can hold
		// a step that works once. Desktop opens its settings when /install loads.
		document.querySelector(".route-content") !== null &&
		window.location.pathname !== "/install" &&
		![...holds].some((active) => active()) &&
		!hasUnsavedOsInput(document) &&
		// Files on an unsent message, and any app or page inside this one.
		!document.querySelector(
			'.workspace-chat-composer-files, iframe, [aria-busy="true"], [data-streaming="true"]',
		) &&
		// Notices are dialogs too, the one about this version included.
		openOverlays().every((overlay) =>
			overlay.querySelector("[data-toast-title]"),
		) &&
		// Desktop's browser tabs follow the chat this page has open.
		!root.hasAttribute("data-tedix-desktop-browser") &&
		!holdsBrowserTabs(root.getAttribute("data-tedix-person-browser")) &&
		!window.speechSynthesis?.speaking &&
		[...document.querySelectorAll<HTMLMediaElement>("audio, video")].every(
			(media) => media.paused,
		) &&
		// Editors and imports with unsaved work object to leaving the page.
		window.dispatchEvent(new Event("beforeunload", { cancelable: true }))
	);
}

function holdsBrowserTabs(snapshot: string | null): boolean {
	if (!snapshot) return false;
	try {
		const { tabs, floating } = JSON.parse(snapshot) as {
			tabs?: unknown[];
			floating?: boolean;
		};
		return Boolean(floating || tabs?.length !== 0);
	} catch {
		return true;
	}
}

/** Note this reload before it happens, so a page that stays old never loops. */
function claimReload(sha: string): boolean {
	try {
		const last = window.sessionStorage.getItem(LAST_RELOAD_KEY)?.split(":");
		if (
			last?.[0] === sha ||
			Date.now() - Number(last?.[1] ?? 0) < RELOAD_GAP_MS
		)
			return false;
		window.sessionStorage.setItem(LAST_RELOAD_KEY, `${sha}:${Date.now()}`);
		return true;
	} catch {
		return false;
	}
}

export function installBackgroundReload({
	newerVersion,
	mayReload,
}: {
	/** Asks the server now, so a page that cannot be loaded is not left. */
	newerVersion: () => Promise<string | undefined>;
	mayReload: () => boolean;
}): () => void {
	let hiddenSince = document.hidden ? Date.now() : undefined;
	let checking = false;
	const onVisibility = () => {
		hiddenSince = document.hidden ? (hiddenSince ?? Date.now()) : undefined;
	};
	const unseen = () =>
		hiddenSince !== undefined &&
		Date.now() - hiddenSince >= HIDDEN_FOR_MS &&
		mayReload();
	const check = async () => {
		if (checking || !unseen()) return;
		checking = true;
		try {
			const sha = await newerVersion();
			if (sha && unseen() && claimReload(sha)) window.location.reload();
		} finally {
			checking = false;
		}
	};
	document.addEventListener("visibilitychange", onVisibility);
	const timer = window.setInterval(check, CHECK_MS);
	return () => {
		document.removeEventListener("visibilitychange", onVisibility);
		window.clearInterval(timer);
	};
}
