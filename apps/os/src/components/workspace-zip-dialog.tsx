import { useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import type { FolderFile } from "@/lib/folder-files";
import { uploadProblem } from "@/lib/workspace-file-upload";
import type { WorkspaceZipImport } from "@/lib/workspace-zip-import";

type Review = { file: File; result?: WorkspaceZipImport; problem?: string };

export function WorkspaceZipDialog({
	file,
	onChoose,
}: {
	file?: File;
	onChoose: (files: FolderFile[]) => void;
}) {
	const [review, setReview] = useState<Review>();
	useEffect(() => {
		if (!file) return;
		const controller = new AbortController();
		void import("@/lib/workspace-zip-import")
			.then(({ readWorkspaceZip }) => readWorkspaceZip(file, controller.signal))
			.then(
				(result) => {
					if (!controller.signal.aborted) setReview({ file, result });
				},
				(error: unknown) => {
					if (!controller.signal.aborted)
						setReview({
							file,
							problem:
								error instanceof Error
									? error.message
									: "This ZIP could not be read.",
						});
				},
			);
		return () => controller.abort();
	}, [file]);

	const shown = !file || review?.file === file ? review : undefined;
	const result = shown?.result;
	const count = result?.files.length ?? 0;
	const shownFile = file ?? shown?.file;
	const keep = shownFile && !uploadProblem(shownFile);
	return (
		<Dialog
			open={Boolean(file)}
			onOpenChange={(open) => !open && onChoose([])}
			onOpenChangeComplete={(open) => {
				if (!open && !file) setReview(undefined);
			}}
		>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>Import files from ZIP</DialogTitle>
					<DialogDescription>{shownFile?.name}</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<Text as="p" role="body" aria-live="polite">
						{shown?.problem ??
							(result
								? count === 0
									? "There are no files to import."
									: `${count} ${count === 1 ? "file is" : "files are"} ready to import with the folder structure from the ZIP.`
								: "Reading ZIP…")}
					</Text>
					{result && result.skipped.length > 0 && (
						<>
							<Text as="p" role="label">
								{result.skipped.length} left out
							</Text>
							<ul className="m-0 list-disc space-y-2 ps-5">
								{result.skipped.map(({ path, reason }, index) => (
									<li key={index} className="wrap-anywhere">
										<Text as="span" role="label">
											{path || "Unnamed entry"}
										</Text>
										<Text as="p" role="caption" tone="secondary">
											{reason}
										</Text>
									</li>
								))}
							</ul>
						</>
					)}
				</DialogBody>
				<DialogFooter>
					<Button variant="ghost" onClick={() => onChoose([])}>
						Cancel
					</Button>
					{keep && (
						<Button
							variant="outline"
							onClick={() => onChoose([{ file: shownFile }])}
						>
							Upload ZIP as a file
						</Button>
					)}
					<Button
						disabled={!count}
						onClick={() => result && onChoose(result.files)}
					>
						Import files
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
