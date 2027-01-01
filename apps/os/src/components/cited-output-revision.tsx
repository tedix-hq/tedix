import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { slideDeckLogo } from "@tedix/api-contract/utils/presentation-style";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { OutputContentView } from "./output-content";
import { ReadOnlySlide } from "./output-slide-element";
import { useOutputContentWithImages } from "@/lib/use-output-assets";
import { osQuery } from "@/lib/os-query-options";
import { isAuthorizationError, isNotFoundError } from "@/lib/orpc-error";
import { sheetSourceHref } from "@/lib/sheet-source-link";

function PreviewBody({
	outputId,
	content,
	slide,
}: {
	outputId: string;
	content: OsOutputContent;
	slide?: number;
}) {
	const body = useOutputContentWithImages(outputId, content);
	const [page, setPage] = useState(slide ?? 1);
	if (body.kind !== "presentation")
		return slide ? (
			<p>This source has no slides.</p>
		) : (
			<OutputContentView content={body} />
		);
	const deck = body.deck;
	const current = deck.slides[page - 1];
	if (!current) return <p>This slide is unavailable in the cited version.</p>;
	return (
		<div className="grid gap-2">
			<ReadOnlySlide
				slide={current}
				theme={deck.theme}
				logo={slideDeckLogo(deck, page - 1)}
				index={page - 1}
				className="relative aspect-video overflow-hidden rounded-md"
			/>
			<div className="flex items-center justify-center gap-3">
				<Button
					aria-label="Previous slide"
					variant="ghost"
					size="icon-sm"
					disabled={page === 1}
					onClick={() => setPage(page - 1)}
				>
					<CaretLeft />
				</Button>
				<span aria-live="polite">
					Slide {page} of {deck.slides.length}
				</span>
				<Button
					aria-label="Next slide"
					variant="ghost"
					size="icon-sm"
					disabled={page === deck.slides.length}
					onClick={() => setPage(page + 1)}
				>
					<CaretRight />
				</Button>
			</div>
		</div>
	);
}

/** One saved version of a file, read-only. */
export function CitedOutputRevision({
	outputId,
	revisionId,
	slide,
}: {
	outputId: string;
	revisionId: string;
	slide?: number;
}) {
	const query = useQuery({
		...osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revisionId },
		}),
		retry: (count, error) =>
			!isNotFoundError(error) && !isAuthorizationError(error) && count < 2,
	});
	if (query.isPending) return <p role="status">Opening source…</p>;
	const revision = query.data?.revisions.find(
		(row) => row.id === revisionId && row.outputId === outputId,
	);
	if (query.isError || !revision?.content)
		return <p role="status">This version is unavailable.</p>;
	return (
		<div className="grid min-w-0 gap-2">
			<Link href={sheetSourceHref({ outputId, revision: revision.revision })}>
				Open file version {revision.revision}
			</Link>
			<PreviewBody
				key={revision.id}
				outputId={outputId}
				content={revision.content}
				slide={slide}
			/>
		</div>
	);
}
