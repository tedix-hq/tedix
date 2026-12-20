import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { boundMcpResponse } from "@tedix/mcp-shared/bounded-mcp-response";
import type { PDFDocument as PdfDocument } from "pdf-lib";
import {
	arrayBufferToBase64,
	base64ToBytes,
	ExternalRequestInputError,
	parseDataUrl,
} from "./handler-external-request-helpers";
import { readToolConfigStringArray } from "./tool-config-extensions";

export {
	applyMcpCustomHeaders,
	expandExternalBodyTemplate,
	ExternalRequestInputError,
	parseDataUrl,
	setHeaderIfMissing,
} from "./handler-external-request-helpers";

function normalizedContentType(contentType: string): string {
	return contentType.split(";")[0]?.trim().toLowerCase() ?? "";
}

function appendScalarFormValue(
	append: (value: string) => void,
	value: unknown,
): void {
	if (value === undefined || value === null) return;
	if (Array.isArray(value)) {
		for (const item of value) appendScalarFormValue(append, item);
		return;
	}
	if (typeof value === "object") {
		append(JSON.stringify(value));
		return;
	}
	append(String(value));
}

function fileParamToBytes(
	paramName: string,
	value: unknown,
): { bytes: Uint8Array; filename: string; mimeType: string } {
	let rawContent: unknown = value;
	let filename = paramName;
	let mimeType = "application/octet-stream";

	if (isRecord(value)) {
		rawContent = value.content ?? value.data ?? value.base64;
		const candidateFilename = value.filename ?? value.name;
		if (typeof candidateFilename === "string" && candidateFilename.trim()) {
			filename = candidateFilename.trim();
		}
		const candidateMimeType = value.mimeType ?? value.type;
		if (typeof candidateMimeType === "string" && candidateMimeType.trim()) {
			mimeType = candidateMimeType.trim();
		}
	}

	if (typeof rawContent !== "string" || rawContent.trim() === "") {
		throw new ExternalRequestInputError(
			`File parameter "${paramName}" must be a data URL, base64 string, or object with content/data/base64.`,
		);
	}

	const dataUrl = parseDataUrl(rawContent.trim());
	const base64 = dataUrl?.base64 ?? rawContent;
	if (dataUrl?.mimeType) mimeType = dataUrl.mimeType;

	try {
		const bytes = base64ToBytes(base64);
		return { bytes, filename, mimeType };
	} catch {
		throw new ExternalRequestInputError(
			`File parameter "${paramName}" is not valid base64 file content.`,
		);
	}
}

export async function fileParamToBlob(
	paramName: string,
	value: unknown,
): Promise<{ blob: Blob; filename: string }> {
	if (isRecord(value) && Array.isArray(value.parts)) {
		if (value.parts.length === 0 || value.parts.length > 20) {
			throw new ExternalRequestInputError(
				`File parameter "${paramName}" must include between 1 and 20 PDF parts.`,
			);
		}
		const { PDFDocument } = await import("pdf-lib");
		const merged = await PDFDocument.create();
		for (const part of value.parts) {
			const source = fileParamToBytes(paramName, part);
			let pdf: PdfDocument;
			try {
				pdf = await PDFDocument.load(source.bytes);
			} catch {
				throw new ExternalRequestInputError(
					`File parameter "${paramName}" contains a part that is not a valid PDF.`,
				);
			}
			const pages = await merged.copyPages(pdf, pdf.getPageIndices());
			for (const page of pages) merged.addPage(page);
		}
		const bytes = await merged.save();
		const filename =
			typeof value.filename === "string" && value.filename.trim()
				? value.filename.trim()
				: `${paramName}.pdf`;
		return {
			blob: new Blob([bytes], { type: "application/pdf" }),
			filename,
		};
	}

	const file = fileParamToBytes(paramName, value);
	return {
		blob: new Blob([file.bytes], { type: file.mimeType }),
		filename: file.filename,
	};
}

export async function buildMultipartBody(
	params: Record<string, unknown>,
	fileParams: string[],
): Promise<FormData> {
	const form = new FormData();
	const fileParamSet = new Set(fileParams);

	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null) continue;
		if (fileParamSet.has(key)) {
			const file = await fileParamToBlob(key, value);
			form.append(key, file.blob, file.filename);
			continue;
		}
		appendScalarFormValue((next) => form.append(key, next), value);
	}

	return form;
}

export function buildUrlEncodedBody(
	params: Record<string, unknown>,
): URLSearchParams {
	const body = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		appendScalarFormValue((next) => body.append(key, next), value);
	}
	return body;
}

export function fileParamsFromConfig(config: ToolConfig): string[] {
	return readToolConfigStringArray(config, "fileParams");
}

export function stringParamsFromConfig(
	config: ToolConfig,
	key: "headerParams" | "queryParams" | "runtimeOnlyParams",
): string[] {
	return readToolConfigStringArray(config, key);
}

export function consumeNamedParams(
	params: Record<string, unknown>,
	names: string[],
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const name of names) {
		const value = params[name];
		if (value === undefined || value === null) continue;
		out[name] = value;
		delete params[name];
	}
	return out;
}

function filenameFromContentDisposition(
	contentDisposition: string | null,
): string | null {
	if (!contentDisposition) return null;
	const encoded = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition)?.[1];
	if (encoded) {
		try {
			return decodeURIComponent(encoded.replace(/^"|"$/g, ""));
		} catch {
			return encoded.replace(/^"|"$/g, "");
		}
	}
	return /filename="?([^";]+)"?/i.exec(contentDisposition)?.[1]?.trim() ?? null;
}

function isTextResponseContentType(contentType: string): boolean {
	const normalized = normalizedContentType(contentType);
	return (
		normalized.startsWith("text/") ||
		normalized.includes("xml") ||
		normalized.includes("html") ||
		normalized.includes("csv") ||
		normalized.includes("yaml")
	);
}

export function textExternalRequestBody(value: unknown): string {
	if (typeof value === "string") return value;
	if (
		value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.hasOwn(value, "body")
	) {
		const body = (value as Record<string, unknown>).body;
		return typeof body === "string" ? body : JSON.stringify(body ?? "");
	}
	return JSON.stringify(value ?? "");
}

async function attachPdfPageCount(value: unknown): Promise<unknown> {
	if (!isRecord(value)) return value;
	const envelope = isRecord(value.objects) ? value.objects : value;
	const content = envelope.content;
	const filename = envelope.filename;
	const mimeType = envelope.mimeType ?? envelope.mimetype;
	if (
		typeof content !== "string" ||
		!envelope.base64Encoded ||
		!(
			(typeof mimeType === "string" && mimeType === "application/pdf") ||
			(typeof filename === "string" && filename.toLowerCase().endsWith(".pdf"))
		)
	) {
		return value;
	}
	try {
		const { PDFDocument } = await import("pdf-lib");
		envelope.pageCount = (
			await PDFDocument.load(base64ToBytes(content))
		).getPageCount();
	} catch {
		// Preserve the provider response when its declared PDF cannot be inspected.
	}
	return value;
}

export async function parseExternalResponse(
	response: Response,
	config: ToolConfig,
): Promise<unknown> {
	if (response.status === 204 || response.status === 205) return null;

	response = await boundMcpResponse(response);
	const contentType = response.headers.get("content-type") ?? "";
	const normalizedType = normalizedContentType(contentType);
	const responseMode = config.responseMode ?? "auto";
	const isJsonResponse =
		normalizedType === "application/json" || normalizedType.endsWith("+json");

	if (
		(response.status >= 400 && isJsonResponse) ||
		responseMode === "json" ||
		(responseMode === "auto" && isJsonResponse)
	) {
		const text = await response.text();
		if (text === "") return null;

		let data: unknown;
		try {
			data = JSON.parse(text);
		} catch {
			return text;
		}
		return attachPdfPageCount(data);
	}
	if (
		responseMode === "text" ||
		(responseMode === "auto" && isTextResponseContentType(contentType))
	) {
		return response.text();
	}

	const buffer = await response.arrayBuffer();
	const result: Record<string, unknown> = {
		filename: filenameFromContentDisposition(
			response.headers.get("content-disposition"),
		),
		mimeType: contentType || "application/octet-stream",
		base64encoded: true,
		content: arrayBufferToBase64(buffer),
	};
	if (normalizedType === "application/pdf") {
		try {
			const { PDFDocument } = await import("pdf-lib");
			result.pageCount = (await PDFDocument.load(buffer)).getPageCount();
		} catch {
			// Return the upstream bytes even if PDF metadata cannot be inspected.
		}
	}
	return result;
}
