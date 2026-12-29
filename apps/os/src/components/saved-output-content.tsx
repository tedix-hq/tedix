import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { OutputContentView } from "@/components/output-content";
import { useOutputContentWithImages } from "@/lib/use-output-assets";

/** A saved file's content, with the images stored with it read for display. */
export function SavedOutputContentView({
	outputId,
	content,
	passageIndex,
}: {
	outputId: string;
	content: OsOutputContent;
	passageIndex?: number;
}) {
	return (
		<OutputContentView
			content={useOutputContentWithImages(outputId, content)}
			passageIndex={passageIndex}
		/>
	);
}
