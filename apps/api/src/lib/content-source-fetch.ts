import { guardedFetch } from "@tedix/ssrf-guard";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";

export const CONTENT_XML_TIMEOUT_MS = 15_000;
const MAX_CONTENT_XML_BYTES = 10 * 1024 * 1024;

export class ContentXmlTooLargeError extends Error {
	constructor() {
		super("Content source XML exceeds the 10 MiB response limit");
	}
}

/**
 * Fetch a URL a tenant configured as a content source (page, PDF, sitemap,
 * feed, and the links those documents name). A tenant may point at its own
 * Tedix-served site, never at a local or private address; every redirect hop
 * is checked again.
 */
export function fetchContentSource(
	url: string,
	init?: RequestInit,
): Promise<Response> {
	return guardedFetch(url, init, { allowHttp: true, allowTedixHosts: true });
}

export async function fetchContentSourceXml(
	url: string,
	signal = AbortSignal.timeout(CONTENT_XML_TIMEOUT_MS),
	accept?: string,
): Promise<{ xml: string | null; status: number; statusText: string }> {
	const headers = new Headers({ "User-Agent": "Tedix-Content-Bot/1.0" });
	if (accept) headers.set("Accept", accept);
	const response = await fetchContentSource(url, { headers, signal });
	const { status, statusText } = response;
	if (!response.ok) {
		void response.body?.cancel().catch(() => undefined);
		return { xml: null, status, statusText };
	}

	const bytes = await readBytesCapped(response, MAX_CONTENT_XML_BYTES, signal);
	if (bytes === null) {
		void response.body?.cancel().catch(() => undefined);
		throw new ContentXmlTooLargeError();
	}
	return { xml: new TextDecoder().decode(bytes), status, statusText };
}
