import type {
	OsPresentationCanvasSlide,
	OsPresentationElement,
	OsPresentationLogo,
	OsPresentationTheme,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { useEffect } from "react";
import { ensureSlideFontLoaded } from "@/lib/slide-fonts";
import {
	slideBackgroundMarkup,
	slideConnectorElements,
	slideElementMarkup,
	slideElementStyle,
	slideThemeFontFamily,
} from "@tedix/api-contract/utils/presentation-style";
import { usePresentationAppearance } from "@/lib/presentation-appearance";

export function useSlideTextColor() {
	const { appearance } = usePresentationAppearance();
	return (
		appearance?.slideTones?.neutral ?? appearance?.light.foreground ?? "#111111"
	);
}

/** A slide's background layers and, when given, the deck logo in its corner. */
export function SlideBackground({
	slide,
	logo,
}: {
	slide: OsPresentationCanvasSlide;
	logo?: OsPresentationLogo;
}) {
	const organization = usePresentationAppearance();
	return (
		<div
			style={{ display: "contents" }}
			dangerouslySetInnerHTML={{
				__html: slideBackgroundMarkup(slide, "canvas", organization, logo),
			}}
		/>
	);
}

export function SlideElementContent({
	element,
}: {
	element: OsPresentationElement;
}) {
	const organization = usePresentationAppearance();
	return (
		<div
			style={{ display: "contents" }}
			dangerouslySetInnerHTML={{
				__html: slideElementMarkup(element, "canvas", organization),
			}}
		/>
	);
}

/** Shared whitespace and wrapping for all slide surfaces. */
export const SLIDE_ELEMENT_CLASS =
	"absolute overflow-hidden whitespace-pre-wrap [overflow-wrap:break-word]";

export function useSlideElementFont(fontFamily: string | undefined) {
	useEffect(() => ensureSlideFontLoaded(fontFamily), [fontFamily]);
}

/**
 * The read-only element: the committed deck canvas, the read view rail, and
 * the editor rail. The editor stage renders the same {@link slideElementStyle}
 * box with an editable textarea inside.
 */
export function ReadOnlyElement({
	element,
	theme,
}: {
	element: OsPresentationElement;
	theme?: OsPresentationTheme;
}) {
	const organization = usePresentationAppearance();
	useSlideElementFont(slideThemeFontFamily(element, theme));
	return (
		<div
			className={SLIDE_ELEMENT_CLASS}
			data-slide-element={element.id}
			style={slideElementStyle(element, "canvas", organization, theme)}
		>
			<SlideElementContent element={element} />
		</div>
	);
}

export function ReadOnlySlide({
	slide,
	className,
	theme,
	logo,
}: {
	slide: OsPresentationCanvasSlide;
	className: string;
	theme?: OsPresentationTheme;
	logo?: OsPresentationLogo;
}) {
	const color = useSlideTextColor();
	return (
		<div
			className={className}
			style={{
				background: slide.background,
				color,
				containerType: "inline-size",
			}}
		>
			<SlideBackground slide={slide} logo={logo} />
			{slideConnectorElements(slide.elements).map((element) => (
				<ReadOnlyElement key={element.id} element={element} theme={theme} />
			))}
		</div>
	);
}
