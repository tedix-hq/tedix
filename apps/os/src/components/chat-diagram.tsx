import type { Mounted } from "pele/lazy";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { cn } from "@/lib/utils";
import { ZoomableImage } from "./zoomable-image";

/** The renderer and the parser of this kind of diagram, on first use. */
async function loadRenderer(source: string) {
	const [pele, { default: createDOMPurify }] = await Promise.all([
		import("pele/lazy"),
		import("dompurify"),
	]);
	await pele.load(pele.detectType(source));
	return { pele, purify: createDOMPurify(window) };
}

/** The colors come from the page; a picture on its own has to bring them. */
function pictureUrl(svg: SVGSVGElement): string {
	const copy = svg.cloneNode(true) as SVGSVGElement;
	const shown = getComputedStyle(svg);
	for (const name of shown)
		if (name.startsWith("--pele-"))
			copy.style.setProperty(name, shown.getPropertyValue(name));
	copy.style.maxWidth = "none";
	copy.style.maxHeight = "none";
	return URL.createObjectURL(
		new Blob([new XMLSerializer().serializeToString(copy)], {
			type: "image/svg+xml",
		}),
	);
}

/**
 * A Mermaid diagram of a reply, drawn in the app's colors. It draws nothing
 * until `onDrawn`; a source it cannot draw goes to `onFail`, so the caller
 * can keep the code on screen meanwhile.
 */
export function ChatDiagram({
	source,
	hidden,
	onDrawn,
	onFail,
}: {
	source: string;
	hidden: boolean;
	onDrawn: () => void;
	onFail: () => void;
}) {
	const place = useRef<HTMLSpanElement>(null);
	const [picture, setPicture] = useState<string | null>(null);
	const latest = useRef({ onDrawn, onFail });
	latest.current = { onDrawn, onFail };

	useEffect(() => {
		let mounted: Mounted | undefined;
		let ended = false;
		const fail = () => {
			if (!ended) latest.current.onFail();
		};
		loadRenderer(source)
			.then(({ pele, purify }) => {
				if (ended || !place.current) return;
				mounted = pele.mount(place.current, source, {
					links: false,
					images: false,
					zoom: false,
					autoDirection: false,
					sanitize: (svg) =>
						purify.sanitize(svg, {
							USE_PROFILES: { svg: true, svgFilters: true },
							FORBID_TAGS: ["a", "image", "foreignObject", "style"],
							FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
							RETURN_DOM_FRAGMENT: true,
						}) ?? document.createDocumentFragment(),
					onRender: () => {
						if (!ended) latest.current.onDrawn();
					},
					onError: fail,
				});
			})
			.catch(fail);
		return () => {
			ended = true;
			mounted?.destroy();
		};
	}, [source]);

	useEffect(
		() => () => {
			if (picture) URL.revokeObjectURL(picture);
		},
		[picture],
	);

	return (
		<>
			<Button
				type="button"
				variant="ghost"
				multiline
				aria-label="Open diagram large"
				className={cn(
					"chat-markdown-diagram w-full cursor-zoom-in !px-3 !py-4",
					hidden && "!hidden",
				)}
				onClick={(event) => {
					const svg = event.currentTarget.querySelector("svg");
					if (svg) setPicture(pictureUrl(svg));
				}}
			>
				<span ref={place} />
			</Button>
			<Dialog
				open={picture !== null}
				onOpenChange={(open) => {
					if (!open) setPicture(null);
				}}
			>
				<DialogContent size="xl" className="sm:max-w-[min(92vw,80rem)]">
					<DialogHeader>
						<DialogTitle>Diagram</DialogTitle>
					</DialogHeader>
					{picture ? <ZoomableImage src={picture} alt="Diagram" /> : null}
				</DialogContent>
			</Dialog>
		</>
	);
}
