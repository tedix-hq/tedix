import { useEffect, useState } from "react";
import { Button, buttonVariants } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { PdfPagePreview } from "@/components/pdf-page-preview";

export function DocumentPdfPreview({
	file,
	onClose,
}: {
	file: File;
	onClose: () => void;
}) {
	const [pdf, setPdf] = useState<{ file: File; url: string }>();
	const [page, setPage] = useState(1);
	const [pageCount, setPageCount] = useState(0);
	useEffect(() => {
		const url = URL.createObjectURL(file);
		setPdf({ file, url });
		setPage(1);
		setPageCount(0);
		return () => URL.revokeObjectURL(url);
	}, [file]);
	const url = pdf?.file === file ? pdf.url : undefined;
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent size="xl">
				<DialogHeader>
					<DialogTitle>Page preview</DialogTitle>
					<DialogDescription>
						Pages from the saved document. To print, open the PDF in a new tab
						and use its print command.
					</DialogDescription>
				</DialogHeader>
				{url && (
					<div className="min-w-0 bg-kumo-recessed p-2 sm:p-4">
						<PdfPagePreview
							key={`${url}:${page}`}
							url={url}
							page={page}
							onPageCount={setPageCount}
						/>
					</div>
				)}
				<DialogFooter>
					{pageCount > 1 && (
						<nav
							aria-label="Preview pages"
							className="mr-auto flex items-center gap-2"
						>
							<Button
								size="sm"
								variant="outline"
								className="max-sm:min-h-11"
								disabled={page <= 1}
								onClick={() => setPage(page - 1)}
							>
								Previous
							</Button>
							<span role="status">
								{page} of {pageCount}
							</span>
							<Button
								size="sm"
								variant="outline"
								className="max-sm:min-h-11"
								disabled={page >= pageCount}
								onClick={() => setPage(page + 1)}
							>
								Next
							</Button>
						</nav>
					)}
					{url && pageCount > 0 && (
						<>
							<a
								className={buttonVariants({
									variant: "outline",
									className: "max-sm:min-h-11",
								})}
								href={url}
								target="_blank"
								rel="noopener noreferrer"
							>
								Open PDF to print
							</a>
							<a
								className={buttonVariants({ className: "max-sm:min-h-11" })}
								href={url}
								download={file.name}
							>
								Download PDF
							</a>
						</>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
