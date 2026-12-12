import {
	DecisionSourcesSchema,
	type DecisionSource,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileText, CaretLeft, CaretRight } from "@phosphor-icons/react";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { slideDeckLogo } from "@tedix/api-contract/utils/presentation-style";
import { Button } from "./kumo/button";
import { Surface } from "./kumo/surface";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "./kumo/dialog";
import { OutputContentView } from "./output-content";
import { ReadOnlySlide } from "./output-slide-element";
import { useOutputContentWithImages } from "@/lib/use-output-assets";
import { osQuery } from "@/lib/os-query-options";
import { isAuthorizationError, isNotFoundError } from "@/lib/orpc-error";

type Citation = {
	outputId: string;
	revisionId: string;
	title: string;
	slide?: number;
	inline?: boolean;
	/** Names the saved version beside the title, e.g. "Revision 3". */
	version?: string;
};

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

function Revision({ outputId, revisionId, slide }: Citation) {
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
		<PreviewBody
			key={revision.id}
			outputId={outputId}
			content={revision.content}
			slide={slide}
		/>
	);
}

export function CitedOutput(props: Citation) {
	const [open, setOpen] = useState(false);
	const label =
		props.title +
		(props.version ? " · " + props.version : "") +
		(props.slide ? " · Slide " + props.slide : "");
	return (
		<div className="min-w-0">
			{props.inline && (
				<Surface className="max-h-80 overflow-auto p-2">
					<Revision {...props} />
				</Surface>
			)}
			<Button variant="ghost" onClick={() => setOpen(true)}>
				<FileText aria-hidden="true" />
				{label}
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent size="xl">
					<DialogHeader>
						<DialogTitle>
							{props.title}
							{props.version ? " · " + props.version : ""}
						</DialogTitle>
					</DialogHeader>
					<Revision {...props} />
				</DialogContent>
			</Dialog>
		</div>
	);
}

export function DecisionOutputSources({
	sources,
	requestSources,
}: {
	sources?: DecisionSource[];
	requestSources?: unknown;
}) {
	const rows = DecisionSourcesSchema.safeParse(requestSources).data ?? [];
	const outputs = new Map<
		string,
		Extract<DecisionSource, { kind: "output" }>
	>();
	for (const source of [...rows, ...(sources ?? [])])
		if (source.kind === "output")
			outputs.set(source.revisionId + ":" + (source.slide ?? ""), source);
	return [...outputs].map(([key, source]) => (
		<CitedOutput
			key={key}
			outputId={source.id}
			revisionId={source.revisionId}
			title={source.title ?? "Open source"}
			slide={source.slide}
		/>
	));
}
