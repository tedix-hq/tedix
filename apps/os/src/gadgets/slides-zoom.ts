import type { SlidesContext } from "./slides-context";

/** Zoom levels ⌘+ and ⌘− step through, as on-screen pixels per slide pixel. */
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MAX_ZOOM = 4;

/** Zoom and fit for the slide canvas: buttons, pinch and window size. */
export function createSlidesZoom(ctx: SlidesContext) {
	const { bridge, main, stage, canvasArea, button } = ctx;
	/** On-screen pixels per slide pixel, or undefined to fit the slide. */
	let zoom: number | undefined;

	/** The scale that shows the whole slide, or undefined before layout. */
	function fitScale() {
		const padding = parseFloat(getComputedStyle(canvasArea).paddingLeft) || 0;
		const width = canvasArea.clientWidth - padding * 2,
			height = canvasArea.clientHeight - padding * 2;
		if (width <= 0 || height <= 0) return undefined;
		return Math.max(120, Math.floor(Math.min(width, (height * 16) / 9))) / 1200;
	}
	/** Size the stage: fitted, or at the chosen zoom (never smaller than fit). */
	function fit() {
		const fitted = fitScale();
		if (fitted === undefined) return;
		if (zoom !== undefined && zoom <= fitted * 1.002) zoom = undefined;
		const scale = zoom ?? fitted;
		stage.style.width = `${Math.floor(1200 * scale)}px`;
		main.toggleAttribute("data-zoomed", zoom !== undefined);
		const label = zoom === undefined ? "Fit" : bridge.format.percent(zoom);
		button("zoom-fit").textContent = label;
		button("zoom-out").disabled = zoom === undefined;
		button("zoom-in").disabled = scale >= MAX_ZOOM;
	}
	/**
	 * Zoom to `scale` (undefined fits the slide), keeping the slide point under
	 * `anchor` (client coordinates; the middle of the view by default) in place.
	 */
	function setZoom(
		scale: number | undefined,
		anchor?: { x: number; y: number },
	) {
		const fitted = fitScale();
		if (fitted === undefined) return;
		const area = canvasArea.getBoundingClientRect();
		const at = anchor ?? {
			x: area.left + area.width / 2,
			y: area.top + area.height / 2,
		};
		const before = stage.getBoundingClientRect();
		const point =
			before.width > 0
				? {
						x: (at.x - before.left) / before.width,
						y: (at.y - before.top) / before.height,
					}
				: { x: 0.5, y: 0.5 };
		zoom =
			scale === undefined
				? undefined
				: Math.min(Math.max(MAX_ZOOM, fitted), Math.max(fitted, scale));
		fit();
		const after = stage.getBoundingClientRect();
		canvasArea.scrollLeft += after.left + point.x * after.width - at.x;
		canvasArea.scrollTop += after.top + point.y * after.height - at.y;
	}
	function stepZoom(by: 1 | -1) {
		const current = zoom ?? fitScale() ?? 1;
		setZoom(
			by > 0
				? (ZOOM_STEPS.find((step) => step > current * 1.002) ?? MAX_ZOOM)
				: [...ZOOM_STEPS].reverse().find((step) => step < current / 1.002),
		);
	}
	button("zoom-in").onclick = () => stepZoom(1);
	button("zoom-out").onclick = () => stepZoom(-1);
	button("zoom-fit").onclick = () => setZoom(undefined);
	// A trackpad pinch arrives as a wheel event with Ctrl held.
	canvasArea.addEventListener(
		"wheel",
		(event) => {
			if (!(event.ctrlKey || event.metaKey)) return;
			event.preventDefault();
			const factor = Math.exp(
				-Math.max(-50, Math.min(50, event.deltaY)) * 0.01,
			);
			setZoom((zoom ?? fitScale() ?? 1) * factor, {
				x: event.clientX,
				y: event.clientY,
			});
		},
		{ passive: false },
	);
	const fitObserver =
		typeof ResizeObserver === "function" ? new ResizeObserver(fit) : undefined;
	fitObserver?.observe(canvasArea);

	return {
		fit,
		fitScale,
		setZoom,
		stepZoom,
		dispose() {
			fitObserver?.disconnect();
		},
	};
}
