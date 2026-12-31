import {
	getDocument,
	GlobalWorkerOptions,
	PermissionFlag,
	type PDFDocumentProxy,
	type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { useEffect, useRef, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";

GlobalWorkerOptions.workerSrc = workerUrl;

const pdfAssets = `${import.meta.env.BASE_URL}pdfjs/`;
const MAX_CANVAS_SIDE = 1800;
const MAX_TEXT_CHECK_PAGES = 100;

const textIssues = {
	empty: "No readable text",
	partial: "Some characters could not be read",
	failed: "Text could not be checked",
} as const;
type TextIssue = keyof typeof textIssues;

async function readPageText(document: PDFDocumentProxy, page: number) {
	try {
		const { items } = await (await document.getPage(page)).getTextContent();
		const text = items
			.map((item) =>
				"str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
			)
			.join("")
			.trim();
		if (!text.replaceAll("\uFFFD", "").trim())
			return { text: "", issue: "empty" } as const;
		return {
			text,
			issue: text.includes("\uFFFD") ? ("partial" as const) : undefined,
		};
	} catch {
		return { text: "", issue: "failed" } as const;
	}
}

export function PdfPagePreview({
	url,
	page,
	onPageCount,
}: {
	url: string;
	page?: number;
	onPageCount?: (count: number) => void;
}) {
	const [opened, setOpened] = useState<PDFDocumentProxy | null>();
	const [selectedPage, setSelectedPage] = useState(1);
	const [textAccess, setTextAccess] = useState<
		"allowed" | "restricted" | "failed"
	>();
	const [issues, setIssues] = useState<Partial<Record<TextIssue, number[]>>>();
	const currentPage = page ?? selectedPage;
	const wholeFile = page === undefined;

	useEffect(() => {
		const loading = getDocument({
			url,
			cMapUrl: `${pdfAssets}cmaps/`,
			iccUrl: `${pdfAssets}iccs/`,
			standardFontDataUrl: `${pdfAssets}standard_fonts/`,
			wasmUrl: `${pdfAssets}wasm/`,
			// Stop streaming the rest of a range-capable PDF for a single citation.
			disableAutoFetch: !wholeFile,
			disableStream: !wholeFile,
		});
		let disposed = false;
		void (async () => {
			try {
				const document = await loading.promise;
				if (disposed) return;
				setOpened(document);
				onPageCount?.(document.numPages);
				const permissions = await document.getPermissions();
				if (disposed) return;
				const readable =
					!permissions || permissions.includes(PermissionFlag.COPY);
				setTextAccess(readable ? "allowed" : "restricted");
				if (!wholeFile || !readable) return;
				const found: Partial<Record<TextIssue, number[]>> = {};
				const last = Math.min(document.numPages, MAX_TEXT_CHECK_PAGES);
				for (let number = 1; number <= last && !disposed; number++) {
					const { issue } = await readPageText(document, number);
					if (issue) (found[issue] ??= []).push(number);
				}
				if (!disposed) setIssues(found);
			} catch {
				if (!disposed) {
					setOpened((current) => current ?? null);
					setTextAccess("failed");
				}
			}
		})();
		return () => {
			disposed = true;
			void loading.destroy().catch(() => {});
		};
	}, [url, wholeFile, onPageCount]);

	if (opened === undefined)
		return <LoadingArea className="h-60" label="Loading PDF" />;
	if (opened === null)
		return (
			<LoadError
				title="This PDF could not be displayed"
				help="Download the PDF to open it in another viewer."
			/>
		);

	const pageCount = opened.numPages;
	return (
		<div className="min-w-0 space-y-2">
			{wholeFile && (
				<div role="status" className="space-y-1">
					<Text as="p" role="caption" tone="secondary">
						{textAccess === "restricted"
							? "This PDF restricts copying its text."
							: textAccess === "failed"
								? "Embedded text could not be checked in this PDF."
								: issues
									? "This preview checks embedded text only. Text in images is not read."
									: "Checking pages for embedded text…"}
					</Text>
					{issues &&
						Object.entries(issues).map(([issue, pages]) => (
							<Text key={issue} as="p" role="body" className="wrap-anywhere">
								{textIssues[issue as TextIssue]}:{" "}
								{pages.length === 1 ? "page" : "pages"} {pages.join(", ")}.
							</Text>
						))}
					{issues && pageCount > MAX_TEXT_CHECK_PAGES && (
						<Text as="p" role="caption" tone="secondary">
							The summary covers pages 1–{MAX_TEXT_CHECK_PAGES}. Open a later
							page to check it.
						</Text>
					)}
				</div>
			)}
			{wholeFile && pageCount > 1 && (
				<nav
					aria-label="PDF pages"
					className="flex flex-wrap items-center gap-2"
				>
					<Button
						size="sm"
						variant="outline"
						className="max-sm:min-h-11"
						disabled={currentPage === 1}
						onClick={() => setSelectedPage(currentPage - 1)}
					>
						Previous
					</Button>
					<Text as="span" role="label">
						Page {currentPage} of {pageCount}
					</Text>
					<Button
						size="sm"
						variant="outline"
						className="max-sm:min-h-11"
						disabled={currentPage === pageCount}
						onClick={() => setSelectedPage(currentPage + 1)}
					>
						Next
					</Button>
				</nav>
			)}
			<PdfPage
				key={currentPage}
				document={opened}
				page={currentPage}
				textAccess={textAccess}
			/>
		</div>
	);
}

function PdfPage({
	document,
	page,
	textAccess,
}: {
	document: PDFDocumentProxy;
	page: number;
	textAccess?: "allowed" | "restricted" | "failed";
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [status, setStatus] = useState<"loading" | "ready" | "failed">(
		"loading",
	);
	const [reading, setReading] =
		useState<Awaited<ReturnType<typeof readPageText>>>();
	const [showText, setShowText] = useState(false);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		let disposed = false;
		let render: RenderTask | undefined;
		void (async () => {
			try {
				const pdfPage = await document.getPage(page);
				if (disposed) return;
				const original = pdfPage.getViewport({ scale: 1 });
				const viewport = pdfPage.getViewport({
					scale: MAX_CANVAS_SIDE / Math.max(original.width, original.height),
				});
				canvas.width = Math.max(1, Math.ceil(viewport.width));
				canvas.height = Math.max(1, Math.ceil(viewport.height));
				render = pdfPage.render({ canvas, viewport });
				await render.promise;
				if (disposed) return;
				setStatus("ready");
			} catch {
				if (!disposed) setStatus("failed");
			}
		})();
		return () => {
			disposed = true;
			render?.cancel();
		};
	}, [document, page]);

	useEffect(() => {
		if (textAccess !== "allowed") return;
		let disposed = false;
		void readPageText(document, page).then((result) => {
			if (!disposed) setReading(result);
		});
		return () => {
			disposed = true;
		};
	}, [textAccess, document, page]);

	const issue = textAccess === "failed" ? "failed" : reading?.issue;
	const text = reading?.text;

	return (
		<div className="min-w-0 space-y-2" aria-busy={status === "loading"}>
			{status === "loading" && (
				<LoadingArea className="h-60" label={`Loading page ${page}`} />
			)}
			{status === "failed" && (
				<LoadError
					title={`Page ${page} could not be displayed`}
					help="Download the PDF to open it in another viewer."
				/>
			)}
			{(issue || textAccess === "restricted") && (
				<Text as="p" role="body">
					Page {page}:{" "}
					{issue ? textIssues[issue] : "This PDF restricts copying its text"}.
				</Text>
			)}
			{text && (
				<Button
					type="button"
					size="sm"
					variant="outline"
					className="max-sm:min-h-11"
					onClick={() => setShowText(!showText)}
				>
					{showText ? "Show page image" : "Read page text"}
				</Button>
			)}
			<canvas
				ref={canvasRef}
				hidden={status !== "ready" || showText}
				role="img"
				aria-label={`PDF page ${page}`}
				className="h-auto w-full rounded-lg border border-kumo-line bg-white"
			/>
			{showText && (
				<Text as="p" role="body" className="wrap-anywhere whitespace-pre-line">
					{text}
				</Text>
			)}
		</div>
	);
}
