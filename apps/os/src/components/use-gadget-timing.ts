import { createContext, useContext, useEffect, useMemo } from "react";
import type { GadgetCategory, GadgetFailure } from "@/lib/gadget-timing";
import { reportFileArrived } from "@/lib/after-file-arrived";
import { WEBMCP_TELEMETRY_PATH } from "@/lib/webmcp/telemetry";

type Finish = (failure: GadgetFailure) => void;
export const GadgetTiming = createContext<Finish | null>(null);

export function useGadgetTiming(
	openId: string | null,
	category: GadgetCategory,
	failed: boolean,
) {
	// Retain the start across detail reads, retries and changes to the revision.
	const open = useMemo(() => {
		if (
			!openId ||
			typeof document === "undefined" ||
			!document.querySelector('meta[name="gadget-timing"][content="enabled"]')
		)
			return null;
		return { start: performance.now(), done: false, active: false };
	}, [openId]);
	const finish = useMemo<Finish | null>(
		() =>
			open &&
			((failure) => {
				if (open.done) return;
				open.done = true;
				const usableMs =
					failure === "none"
						? Math.min(
								600000,
								Math.max(0, Math.round(performance.now() - open.start)),
							)
						: null;
				void fetch(WEBMCP_TELEMETRY_PATH, {
					method: "POST",
					credentials: "omit",
					referrerPolicy: "no-referrer",
					keepalive: true,
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ gadgetOpen: { category, usableMs, failure } }),
				}).catch(() => {});
			}),
		[category, open],
	);
	useEffect(() => {
		if (!finish || !open || open.done) return;
		open.active = true;
		if (failed) {
			finish("load");
			return;
		}
		const timer = setTimeout(
			() => finish("timeout"),
			Math.max(0, 60000 - (performance.now() - open.start)),
		);
		const close = () => finish("closed");
		window.addEventListener("pagehide", close);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("pagehide", close);
			open.active = false;
			// A detail refresh or Strict Mode remount resumes this same open.
			queueMicrotask(() => {
				if (!open.active) close();
			});
		};
	}, [finish, failed, open]);
	return finish;
}

export function useGadgetResult(result: GadgetFailure | null) {
	const finish = useContext(GadgetTiming);
	useEffect(() => {
		if (result) reportFileArrived();
	}, [result]);
	useEffect(() => {
		if (!finish || !result) return;
		if (result !== "none") {
			finish(result);
			return;
		}
		// Let a committed view paint; discard it if replaced before that paint.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => finish(result));
		});
		return () => cancelAnimationFrame(frame);
	}, [finish, result]);
}
export function GadgetDrawn() {
	useGadgetResult("none");
	return null;
}
