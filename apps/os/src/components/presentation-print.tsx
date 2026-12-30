import "./output-views.css";
import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import type { OsPresentationDeck } from "@tedix/api-contract/schemas/os-output-presentation";
import {
	listOutputImageSources,
	visitOutputImageSources,
} from "@tedix/api-contract/utils/os-output-assets";
import { slideDeckLogo } from "@tedix/api-contract/utils/presentation-style";
import { ReadOnlySlide } from "@/components/output-slide-element";
import { usePresentationAppearance } from "@/lib/presentation-appearance";
import { outputImageQueryOptions } from "@/lib/query-options/workspaces";

const needsCopy = (source: string) =>
	/^(https:\/\/|tedix-asset:)/i.test(source);

export function PresentationPrint({
	workspaceId,
	outputId,
	deck,
}: {
	workspaceId: string;
	outputId: string;
	deck: OsPresentationDeck;
}) {
	const { logoUrl } = usePresentationAppearance();
	const content = useMemo(() => {
		const copy = structuredClone({ kind: "presentation", deck });
		if (logoUrl)
			for (const slide of copy.deck.slides)
				for (const element of slide.elements)
					if (element.type === "logo") element.src ??= logoUrl;
		return copy;
	}, [deck, logoUrl]);
	const urls = useMemo(
		() => listOutputImageSources(content, needsCopy),
		[content],
	);
	const images = useQueries({
		queries: urls.map((url) =>
			outputImageQueryOptions({ workspaceId, outputId, url }),
		),
	});
	// Load the same authorized copies as the editor before print starts.
	const sources = new Map(
		urls.map((url, index) => [url, images[index]?.data?.dataUrl ?? ""]),
	);
	const printable = structuredClone(content);
	visitOutputImageSources(printable, (url) => sources.get(url));
	return (
		<article className="output-print presentation-print">
			{printable.deck.slides.length > 0 &&
				printable.deck.slides.every((slide) => slide.skipped) && (
					<p>All slides are skipped.</p>
				)}
			{printable.deck.slides.map(
				(slide, index) =>
					!slide.skipped && (
						<ReadOnlySlide
							key={slide.id}
							slide={slide}
							links
							className="presentation-print-slide"
							theme={deck.theme}
							logo={slideDeckLogo(printable.deck, index)}
							index={index}
						/>
					),
			)}
		</article>
	);
}
