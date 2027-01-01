import {
	DecisionSourcesSchema,
	type DecisionSource,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { lazy, Suspense, useState } from "react";
import { FileText } from "@phosphor-icons/react";
import { Button } from "./kumo/button";
import { Surface } from "./kumo/surface";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "./kumo/dialog";

type Citation = {
	outputId: string;
	revisionId: string;
	title: string;
	slide?: number;
	inline?: boolean;
	/** Names the saved version beside the title, e.g. "Revision 3". */
	version?: string;
};

const LoadedRevision = lazy(async () => ({
	default: (await import("./cited-output-revision")).CitedOutputRevision,
}));

function Revision({ outputId, revisionId, slide }: Citation) {
	return (
		<Suspense fallback={<p role="status">Opening source…</p>}>
			<LoadedRevision
				outputId={outputId}
				revisionId={revisionId}
				slide={slide}
			/>
		</Suspense>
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
			<Button
				variant="ghost"
				className="max-w-full whitespace-normal break-words text-left"
				onClick={() => setOpen(true)}
			>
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
