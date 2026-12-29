import { useEffect, type RefObject } from "react";
import {
	APP_RUNTIME_PRESENT_METHOD,
	postToAppRuntimeProxy,
} from "./app-runtime-frame-resource";

// While the app presents, its frame covers the whole page: full screen and
// landscape where the browser allows, a pinned frame where it does not
// (iPhone). Back, Esc or leaving full screen ends the show in the app too.
export function useAppRuntimePresentation(
	frameRoot: RefObject<HTMLDivElement | null>,
	container: RefObject<HTMLDivElement | null>,
	presenting: false | "full" | "windowed",
	setPresenting: (presenting: false) => void,
) {
	useEffect(() => {
		const root = frameRoot.current;
		const holder = container.current;
		const iframe = holder?.querySelector("iframe");
		if (!presenting || !root || !holder || !iframe) return;
		const saved = {
			root: root.style.cssText,
			holder: holder.style.flex,
			iframe: iframe.style.cssText,
			page: document.documentElement.style.overflow,
		};
		root.style.cssText =
			"position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;background:#000";
		holder.style.flex = "1 1 0px";
		iframe.style.height = "100%";
		iframe.style.minHeight = "0";
		iframe.style.flex = "1 1 0px";
		document.documentElement.style.overflow = "hidden";
		let ended = false;
		const end = () => {
			if (ended) return;
			ended = true;
			setPresenting(false);
			postToAppRuntimeProxy(iframe, {
				jsonrpc: "2.0",
				method: APP_RUNTIME_PRESENT_METHOD,
				params: { active: false },
			});
		};
		// Back closes the show instead of leaving the page.
		window.history.pushState(
			{ ...(window.history.state ?? {}), tedixPresent: true },
			"",
		);
		const onPopState = () => {
			if (!window.history.state?.tedixPresent) end();
		};
		const onFullscreen = () => {
			if (presenting === "full" && !document.fullscreenElement) end();
		};
		window.addEventListener("popstate", onPopState);
		document.addEventListener("fullscreenchange", onFullscreen);
		const orientation = screen.orientation as ScreenOrientation & {
			lock?: (orientation: string) => Promise<void>;
		};
		if (presenting === "full")
			void root
				.requestFullscreen?.({ navigationUI: "hide" })
				.then(() => orientation?.lock?.("landscape"))
				.catch(() => {});
		return () => {
			window.removeEventListener("popstate", onPopState);
			document.removeEventListener("fullscreenchange", onFullscreen);
			root.style.cssText = saved.root;
			holder.style.flex = saved.holder;
			iframe.style.cssText = saved.iframe;
			document.documentElement.style.overflow = saved.page;
			try {
				orientation?.unlock?.();
			} catch {}
			if (document.fullscreenElement === root)
				void document.exitFullscreen?.().catch(() => {});
			// Ended by the app: drop the entry Back would otherwise land on.
			if (window.history.state?.tedixPresent) window.history.back();
		};
	}, [container, frameRoot, presenting, setPresenting]);
}
