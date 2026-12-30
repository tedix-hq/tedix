import {
	OsPresentationCanvasSlideSchema,
	OsPresentationLogoSchema,
	OsPresentationThemeSchema,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	slideElementStyle,
	slideConnectorElements,
	slideThemeFontFamily,
	type PresentationAppearance,
} from "@tedix/api-contract/utils/presentation-style";
import {
	OS_DECK_MAX_SLIDES,
	OS_SLIDE_MAX_TEXT_CHARS,
} from "@tedix/api-contract/utils/os-output-limits";
import { z } from "zod";
import { createSlideLinkedImages } from "@/lib/slide-linked-images";
import { ensureSlideFontLoaded } from "@/lib/slide-fonts";
import { formatDateTime } from "@/lib/time";
import {
	presentationKeyTarget,
	presentationNavigation,
} from "@/lib/presentation-navigation";

const preview = z.object({
	slide: OsPresentationCanvasSlideSchema.omit({ notes: true }),
	logo: OsPresentationLogoSchema.optional(),
});
export const speakerFrame = z.object({
	current: preview,
	next: preview.optional(),
	notes: z.string().max(OS_SLIDE_MAX_TEXT_CHARS).optional(),
	theme: OsPresentationThemeSchema.optional(),
	index: z.number().int().nonnegative().lt(OS_DECK_MAX_SLIDES),
	count: z.number().int().positive().max(OS_DECK_MAX_SLIDES),
	slideIndices: z
		.array(z.number().int().nonnegative().lt(OS_DECK_MAX_SLIDES))
		.max(OS_DECK_MAX_SLIDES)
		.optional(),
});

/** The audience frame owns navigation; the private popup follows its updates. */
export function openSlidesSpeakerWindow(
	send: (action: { index: number } | { active: false }) => void,
	appearance: PresentationAppearance | undefined,
	readImage: (url: string) => Promise<string>,
) {
	// The desktop app lets only a window with this name open blank. The rest of
	// the name keeps two presentations out of each other's window.
	const popup = window.open(
		"",
		`tedix-speaker-${crypto.randomUUID()}`,
		"popup,width=960,height=720",
	);
	if (!popup) return;
	popup.opener = null;
	const doc = popup.document;
	doc.title = "Speaker view";
	doc.documentElement.lang = document.documentElement.lang;
	const csp = doc.createElement("meta");
	csp.httpEquiv = "Content-Security-Policy";
	csp.content =
		"default-src 'none'; base-uri 'none'; form-action 'none'; img-src data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com";
	doc.head.append(csp);
	const style = doc.createElement("style");
	style.textContent = `
		*{box-sizing:border-box}
		body{margin:0;padding:16px;background:#18181b;color:#fafafa;font:16px system-ui,sans-serif}
		header,nav{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
		header{justify-content:space-between}
		h1,h2{font-size:1rem;margin:0 0 8px}
		button{font:inherit;padding:6px 12px}
		time{font-variant-numeric:tabular-nums}
		.previews{display:grid;grid-template-columns:2fr 1fr;gap:16px;margin:16px 0;align-items:start}
		.canvas{position:relative;container-type:inline-size;aspect-ratio:16/9;overflow:hidden;background:#27272a;color:#111}
		.canvas>div{position:absolute;overflow:hidden;white-space:pre-wrap;overflow-wrap:break-word}
		.canvas>.background{inset:0}
		.notes{white-space:pre-wrap;overflow-wrap:anywhere;max-height:40vh;overflow:auto;background:#27272a;padding:12px}
	`;
	doc.head.append(style);
	doc.body.innerHTML = `
		<header><h1>Speaker view</h1><div>Elapsed <time id="elapsed"></time> · Clock <time id="clock"></time></div></header>
		<nav aria-label="Presentation controls"><button id="prev">Previous</button>
		<span id="position" role="status"></span><button id="next">Next</button><button id="reset">Reset timer</button>
		<button id="exit">End presentation</button></nav>
		<div class="previews"><section><h2>Current slide</h2><div class="canvas" id="current"></div></section>
		<section><h2>Next slide</h2><div class="canvas" id="up-next"></div><p id="last">End of presentation</p></section></div>
		<section><h2>Speaker notes</h2><div class="notes" id="notes" tabindex="0"></div></section>`;
	const find = <T extends HTMLElement = HTMLElement>(id: string) =>
		doc.getElementById(id) as T;
	const linked = createSlideLinkedImages(doc.body, readImage);
	const previous = find<HTMLButtonElement>("prev");
	const next = find<HTMLButtonElement>("next");
	let index = 0;
	let navigation = presentationNavigation([], index);
	let started = performance.now();
	function tick() {
		const seconds = Math.floor((performance.now() - started) / 1000);
		find("elapsed").textContent = [
			Math.floor(seconds / 3600),
			Math.floor((seconds % 3600) / 60),
			seconds % 60,
		]
			.map((part) => String(part).padStart(2, "0"))
			.join(":");
		find("clock").textContent = formatDateTime(Date.now(), {
			timeStyle: "short",
		});
	}
	const go = (target: number | undefined) => {
		if (target !== undefined && target !== index) send({ index: target });
	};
	const end = () => send({ active: false });
	previous.onclick = () => go(navigation.previous);
	next.onclick = () => go(navigation.next);
	find("reset").onclick = () => {
		started = performance.now();
		tick();
	};
	find("exit").onclick = end;
	doc.addEventListener("keydown", (event) => {
		if (event.key === "Escape") return end();
		if (event.key === " " && (event.target as HTMLElement)?.closest("button"))
			return;
		const target = presentationKeyTarget(event.key, navigation);
		if (target === undefined) return;
		event.preventDefault();
		go(target);
	});
	tick();
	const timer = popup.setInterval(tick, 1000);
	const clearTimer = popup.clearInterval.bind(popup);
	popup.addEventListener("pagehide", end);
	const close = () => {
		clearTimer(timer);
		window.removeEventListener("pagehide", close);
		popup.removeEventListener("pagehide", end);
		popup.close();
	};
	window.addEventListener("pagehide", close);

	function paint(
		id: string,
		frame: z.infer<typeof preview> | undefined,
		theme: z.infer<typeof speakerFrame>["theme"],
		slideIndex: number,
	) {
		const canvas = find(id);
		canvas.hidden = !frame;
		canvas.replaceChildren();
		if (!frame) return;
		canvas.style.background = frame.slide.background ?? "#fff";
		const background = doc.createElement("div");
		background.className = "background";
		canvas.append(background);
		const slideAppearance = { ...appearance, slideColors: theme };
		linked.background(background, frame.slide, slideAppearance, frame.logo, {
			theme,
			index: slideIndex,
		});
		for (const element of slideConnectorElements(frame.slide.elements)) {
			const node = doc.createElement("div");
			Object.assign(
				node.style,
				slideElementStyle(element, "canvas", slideAppearance, theme),
			);
			ensureSlideFontLoaded(slideThemeFontFamily(element, theme), doc);
			canvas.append(node);
			linked.element(node, element, slideAppearance);
		}
	}
	return {
		update(frame: z.infer<typeof speakerFrame>) {
			if (popup.closed) return;
			index = frame.index;
			navigation = presentationNavigation(
				frame.slideIndices ?? Array.from({ length: frame.count }, (_, i) => i),
				index,
			);
			paint("current", frame.current, frame.theme, index);
			paint("up-next", frame.next, frame.theme, navigation.next ?? index);
			find("last").hidden = !!frame.next;
			find("position").textContent = navigation.label;
			find("notes").textContent =
				frame.notes || "No speaker notes for this slide.";
			find("notes").scrollTop = 0;
			previous.disabled = navigation.previous === undefined;
			next.disabled = navigation.next === undefined;
		},
		close,
	};
}
