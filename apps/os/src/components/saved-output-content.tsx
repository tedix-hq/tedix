import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { useEffect, useRef, useState } from "react";
import { OutputContentView } from "@/components/output-content";
import { useOutputContentWithImages } from "@/lib/use-output-assets";

/** A saved file's content, with the images stored with it read for display. */
export function SavedOutputContentView({
	outputId,
	content,
	passageIndex,
	cellLocation,
	heading,
	page,
	openingPreview,
}: {
	outputId: string;
	content: OsOutputContent;
	passageIndex?: number;
	cellLocation?: string;
	heading?: string;
	page?: number;
	openingPreview?: boolean;
}) {
	const body = useRef<HTMLDivElement>(null);
	const [missing, setMissing] = useState(false);
	useEffect(() => {
		if (!heading || !body.current) return;
		const target = body.current.querySelector(
			`[data-heading-id="${CSS.escape(heading)}"]`,
		);
		setMissing(!target);
		const frame = requestAnimationFrame(() =>
			(target ?? body.current)?.scrollIntoView({
				block: target ? "center" : "start",
			}),
		);
		return () => cancelAnimationFrame(frame);
	}, [heading, content]);
	const view = (
		<OutputContentView
			content={useOutputContentWithImages(outputId, content)}
			passageIndex={passageIndex}
			cellLocation={cellLocation}
			page={page}
			openingPreview={openingPreview}
		/>
	);
	if (!heading || content.kind !== "document") return view;
	return (
		<div ref={body}>
			{missing && (
				<p role="status">This heading is no longer in the document.</p>
			)}
			{view}
		</div>
	);
}
