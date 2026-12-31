import {
	getDocument,
	GlobalWorkerOptions,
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

export function PdfPagePreview({
	url,
	page,
	onPageCount,
}: {
	url: string;
	page: number;
	onPageCount?: (count: number) => void;
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const [status, setStatus] = useState<"loading" | "ready" | "failed">(
		"loading",
	);
	const [text, setText] = useState("");
	const [showText, setShowText] = useState(false);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const loading = getDocument({
			url,
			cMapUrl: `${pdfAssets}cmaps/`,
			iccUrl: `${pdfAssets}iccs/`,
			standardFontDataUrl: `${pdfAssets}standard_fonts/`,
			wasmUrl: `${pdfAssets}wasm/`,
			// Stop streaming the rest of a range-capable PDF for a single citation.
			disableAutoFetch: true,
			disableStream: true,
		});
		let disposed = false;
		let render: RenderTask | undefined;
		void (async () => {
			try {
				const document = await loading.promise;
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
				onPageCount?.(document.numPages);

				// Scans still show the page image even when there is no text to reflow.
				const { items } = await pdfPage.getTextContent();
				if (disposed) return;
				setText(
					items
						.map((item) =>
							"str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
						)
						.join("")
						.trim(),
				);
			} catch {
				if (!disposed) {
					// Text extraction can fail after the image is already usable.
					setStatus((current) => (current === "ready" ? current : "failed"));
				}
			}
		})();
		return () => {
			disposed = true;
			render?.cancel();
			void loading.destroy().catch(() => {});
		};
	}, [url, page, onPageCount]);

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
