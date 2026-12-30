import type {
	OsPresentationCanvasSlide,
	OsPresentationElement,
	OsPresentationLogo,
	OsPresentationTheme,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { useEffect } from "react";
import { externalWorkbookLink as externalLink } from "@tedix/api-contract/utils/workbook-links";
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
	theme,
	index,
}: {
	slide: OsPresentationCanvasSlide;
	logo?: OsPresentationLogo;
	theme?: OsPresentationTheme;
	index?: number;
}) {
	const organization = usePresentationAppearance();
	return (
		<div
			style={{ display: "contents" }}
			dangerouslySetInnerHTML={{
				__html: slideBackgroundMarkup(
					slide,
					"canvas",
					{ ...organization, slideColors: theme },
					logo,
					{ theme, index: index ?? 0 },
				),
			}}
		/>
	);
}

export function SlideElementContent({
	element,
	theme,
}: {
	element: OsPresentationElement;
	theme?: OsPresentationTheme;
}) {
	const organization = usePresentationAppearance();
	return (
		<div
			style={{ display: "contents" }}
			dangerouslySetInnerHTML={{
				__html: slideElementMarkup(element, "canvas", {
					...organization,
					slideColors: theme,
				}),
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
	links,
}: {
	element: OsPresentationElement;
	theme?: OsPresentationTheme;
	links?: boolean;
}) {
	const organization = usePresentationAppearance();
	useSlideElementFont(slideThemeFontFamily(element, theme));
	const link = links ? externalLink(element.link) : undefined;
	const Tag = link ? "a" : "div";
	const style = slideElementStyle(
		element,
		"canvas",
		{ ...organization, slideColors: theme },
		theme,
	);
	return (
		<Tag
			className={
				link
					? `${SLIDE_ELEMENT_CLASS} no-underline hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2`
					: SLIDE_ELEMENT_CLASS
			}
			href={link}
			target={link ? "_blank" : undefined}
			rel={link ? "noopener noreferrer" : undefined}
			title={link}
			aria-label={link ? element.text || link : undefined}
			data-slide-element={element.id}
			style={link ? { ...style, color: style.color ?? "inherit" } : style}
		>
			<SlideElementContent element={element} theme={theme} />
		</Tag>
	);
}

export function ReadOnlySlide({
	slide,
	className,
	theme,
	logo,
	index,
	links,
}: {
	slide: OsPresentationCanvasSlide;
	className: string;
	theme?: OsPresentationTheme;
	logo?: OsPresentationLogo;
	index?: number;
	links?: boolean;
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
			<SlideBackground slide={slide} logo={logo} theme={theme} index={index} />
			{slideConnectorElements(slide.elements).map((element) => (
				<ReadOnlyElement
					key={element.id}
					element={element}
					theme={theme}
					links={links}
				/>
			))}
		</div>
	);
}
