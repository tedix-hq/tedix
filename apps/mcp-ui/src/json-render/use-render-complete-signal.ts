import { type RefObject, useEffect } from "react";

function decodeImages(root: HTMLElement): Promise<void> {
	const images = Array.from(root.querySelectorAll("img"));
	return Promise.all(
		images.map((image) => {
			if (image.complete) return Promise.resolve();
			if (typeof image.decode === "function") {
				return image.decode().catch(() => undefined);
			}
			return new Promise<void>((resolve) => {
				image.addEventListener("load", () => resolve(), { once: true });
				image.addEventListener("error", () => resolve(), { once: true });
			});
		}),
	).then(() => undefined);
}

export function useRenderCompleteSignal(
	rootRef: RefObject<HTMLElement | null>,
	ready: boolean,
	identity: string,
	preview = false,
) {
	useEffect(() => {
		const root = rootRef.current;
		if (!ready || !root) {
			root?.removeAttribute("data-render-complete");
			document.body?.removeAttribute("data-render-complete");
			return;
		}

		let cancelled = false;
		root.removeAttribute("data-render-complete");
		document.body?.removeAttribute("data-render-complete");

		const waitForFrame = () =>
			new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

		const markComplete = async () => {
			await waitForFrame();
			await waitForFrame();
			await document.fonts?.ready?.catch(() => undefined);
			await decodeImages(root);
			if (cancelled) return;
			root.setAttribute("data-render-complete", "true");
			document.body?.setAttribute("data-render-complete", "true");
			window.dispatchEvent(
				new CustomEvent("tedix:widget-render-complete", {
					detail: preview ? { identity, preview: true } : { identity },
				}),
			);
		};

		void markComplete();
		return () => {
			cancelled = true;
		};
	}, [identity, preview, ready, rootRef]);
}
