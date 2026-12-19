import { NonRetryableError } from "cloudflare:workflows";
import { fetchContentSource } from "../lib/content-source-fetch";
import {
	convertDocumentToMarkdown,
	DocumentConversionFailed,
	DocumentConversionRefusal,
} from "../services/document-conversion";
import { splitConvertedPdf } from "./content-ingestion-pdf";

/**
 * Download a PDF and convert it to markdown with Workers AI `toMarkdown`, on a
 * route the owning organization's Providers admit.
 *
 * `toMarkdown` does the extraction inside the runtime, so no PDF library ships
 * in the apps/api bundle (a Workers bundle is a single file: `await import()`
 * defers evaluation, not bytes, and apps/api cold start is a real cost). It
 * also marks page boundaries as `### Page N`.
 *
 * Caps at ~2 MB to avoid Worker subrequest body limits + isolate memory pressure.
 */
export async function extractPdf(
	env: CloudflareEnv,
	organizationId: string,
	url: string,
): Promise<{ url: string; title: string; content: string }> {
	const PDF_MAX_BYTES = 2 * 1024 * 1024;

	const resp = await fetchContentSource(url, {
		headers: {
			"User-Agent": "Tedix-Content-Bot/1.0",
			Accept: "application/pdf",
		},
	});
	if (!resp.ok) {
		throw new Error(`PDF fetch failed: HTTP ${resp.status}`);
	}
	const buf = await resp.arrayBuffer();
	if (buf.byteLength > PDF_MAX_BYTES) {
		throw new NonRetryableError(
			`PDF too large: ${buf.byteLength} bytes (max ${PDF_MAX_BYTES})`,
		);
	}

	const converted = await convertDocumentToMarkdown(
		env,
		{ organizationId, surface: "content-ingest" },
		{
			name: url.split("/").pop() || "document.pdf",
			blob: new Blob([buf], { type: "application/pdf" }),
		},
	).catch((error: unknown) => {
		// A refused route or a PDF that will not parse fails the retry too.
		if (
			error instanceof DocumentConversionRefusal ||
			error instanceof DocumentConversionFailed
		)
			throw new NonRetryableError(error.message);
		throw error;
	});

	const { title, body } = splitConvertedPdf(converted.data, url);
	if (body.trim().length === 0) {
		throw new NonRetryableError("PDF text extraction returned empty");
	}

	console.log(
		`[ContentIngestion] PDF extracted: ${url} (${converted.tokens} tokens, ${body.length} chars)`,
	);
	return { url, title, content: body };
}
