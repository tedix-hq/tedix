import {
	convertDocumentToMarkdown,
	DocumentConversionFailed,
} from "./document-conversion";
import { getManagementClient } from "@tedix/auth/client";
import {
	fetchConnectionTokenByScopes,
	fetchTenantConnectionTokenByScopes,
} from "@tedix/auth/connection-token-scopes";
import type { OsWorkspacePdfRead } from "@tedix/api-contract/schemas/os-workspace-resources";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { BaseContext } from "../rpc/orpc";
import { createError, ErrorCodes } from "../rpc/orpc";
import { splitConvertedPdf } from "../workflows/content-ingestion-pdf";

const DRIVE_READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const PDF_MAX_BYTES = 2 * 1024 * 1024;
// Flat deadline per provider request, including its JSON body.
const DRIVE_REQUEST_TIMEOUT_MS = 15_000;
// Idle deadline between media body chunks; a progressing download never trips it.
const PDF_BODY_IDLE_TIMEOUT_MS = 15_000;
// Two pages plus metadata stay below Code Mode's 24,000-character result cap.
const PAGE_MAX_CHARS = 7_000;
const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{1,255}$/;

type DriveFileMetadata = {
	id: string;
	name: string;
	mimeType: string;
	modifiedTime: string | null;
	version: string | null;
};

type ReadDependencies = {
	resolveToken?: () => Promise<string | null>;
	fetchImpl?: typeof fetch;
	/** PDF to Markdown; defaults to a route the organization's Providers admit. */
	convert?: (file: { name: string; blob: Blob }) => Promise<{ data: string }>;
	requestTimeoutMs?: number;
	bodyIdleTimeoutMs?: number;
};

function metadataUrl(fileId: string): string {
	const url = new URL(
		`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
	);
	url.searchParams.set("fields", "id,name,mimeType,modifiedTime,version");
	url.searchParams.set("supportsAllDrives", "true");
	return url.href;
}

function mediaUrl(fileId: string): string {
	const url = new URL(
		`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
	);
	url.searchParams.set("alt", "media");
	url.searchParams.set("supportsAllDrives", "true");
	return url.href;
}

function driveReadError(status: number): Error {
	if (status === 401 || status === 403) {
		return createError(
			ErrorCodes.FORBIDDEN,
			"The Google Drive connection cannot read this PDF. Reconnect a Drive REST-capable credential with file access.",
		);
	}
	if (status === 404) {
		return createError(ErrorCodes.NOT_FOUND, "Google Drive PDF not found");
	}
	return createError(
		ErrorCodes.BAD_GATEWAY,
		`Google Drive read failed (HTTP ${status})`,
	);
}

// Bounds a provider await even when the fetch impl ignores its abort signal;
// abort rejections surface as the same typed timeout.
async function withDeadline<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(createError(ErrorCodes.BAD_GATEWAY, message)),
			timeoutMs,
		);
	});
	try {
		return await Promise.race([promise, timeout]);
	} catch (error) {
		if (
			error instanceof Error &&
			(error.name === "AbortError" || error.name === "TimeoutError")
		) {
			throw createError(ErrorCodes.BAD_GATEWAY, message);
		}
		throw error;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function readMetadata(
	fetchImpl: typeof fetch,
	fileId: string,
	token: string,
	timeoutMs: number,
): Promise<DriveFileMetadata> {
	const response = await withDeadline(
		fetchImpl(metadataUrl(fileId), {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json",
			},
			signal: AbortSignal.timeout(timeoutMs),
		}),
		timeoutMs,
		"Google Drive metadata request timed out",
	);
	if (!response.ok) throw driveReadError(response.status);
	const value: unknown = await withDeadline(
		response.json(),
		timeoutMs,
		"Google Drive metadata read timed out",
	);
	if (typeof value !== "object" || value === null) {
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Google Drive returned invalid file metadata",
		);
	}
	const file = value as Record<string, unknown>;
	if (
		file.id !== fileId ||
		typeof file.name !== "string" ||
		file.mimeType !== "application/pdf"
	) {
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"The bound Google Drive object is not a PDF file",
		);
	}
	return {
		id: fileId,
		name: file.name.slice(0, 500),
		mimeType: "application/pdf",
		modifiedTime:
			typeof file.modifiedTime === "string" ? file.modifiedTime : null,
		version: typeof file.version === "string" ? file.version : null,
	};
}

async function readBoundedPdf(
	response: Response,
	idleTimeoutMs: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const contentLength = Number(response.headers.get("content-length") ?? 0);
	if (contentLength > PDF_MAX_BYTES) {
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"PDF exceeds the 2 MB read limit",
		);
	}
	if (!response.body) {
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Google Drive returned an empty PDF body",
		);
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await withDeadline(
				reader.read(),
				idleTimeoutMs,
				"Google Drive PDF download timed out",
			);
			if (done) break;
			size += value.byteLength;
			if (size > PDF_MAX_BYTES) {
				throw createError(
					ErrorCodes.UNPROCESSABLE_CONTENT,
					"PDF exceeds the 2 MB read limit",
				);
			}
			chunks.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	if (
		bytes.byteLength < 5 ||
		new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-"
	) {
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"Google Drive did not return PDF bytes",
		);
	}
	return bytes;
}

function splitPdfPages(
	markdown: string,
): Array<{ page: number; text: string }> {
	const matches = [...markdown.matchAll(/^### Page (\d+)\s*$/gm)];
	if (matches.length === 0) {
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"PDF conversion returned no verifiable page boundaries",
		);
	}
	return matches.map((match, index) => {
		const page = Number(match[1]);
		if (!Number.isSafeInteger(page) || page !== index + 1) {
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"PDF conversion returned invalid page boundaries",
			);
		}
		const next = matches[index + 1];
		return {
			page,
			text: markdown
				.slice(match.index! + match[0].length, next?.index ?? markdown.length)
				.trim(),
		};
	});
}

async function resolveDriveToken(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
	requiredScopes: string[],
): Promise<string | null> {
	const userId = context.descopeUserId ?? context.user?.sub ?? "";
	if (resource.connectionScope !== "tenant" && !userId) return null;

	const tenantId = await getOrganizationDescopeTenantId(
		context.db,
		resource.organizationId,
	);
	if (!tenantId) return null;
	const client = getManagementClient(context.env);
	const scopes =
		requiredScopes.length > 0 ? requiredScopes : [DRIVE_READ_SCOPE];
	const token =
		resource.connectionScope === "tenant"
			? await fetchTenantConnectionTokenByScopes(
					client,
					resource.providerId,
					tenantId,
					scopes,
				)
			: await fetchConnectionTokenByScopes(
					client,
					resource.providerId,
					userId,
					scopes,
					tenantId,
				);
	return token?.accessToken ?? null;
}

/** Live provider read. No PDF bytes, token, or extracted text are persisted. */
export async function readWorkspaceDrivePdf(
	context: BaseContext,
	input: {
		resource: OsWorkspaceResourceRow;
		requiredScopes: string[];
		pageStart: number;
		pageLimit: number;
		charOffset: number;
	},
	dependencies: ReadDependencies = {},
): Promise<OsWorkspacePdfRead> {
	if (!DRIVE_FILE_ID.test(input.resource.providerResourceId)) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The bound Google Drive file ID is invalid",
		);
	}
	const token = dependencies.resolveToken
		? await dependencies.resolveToken()
		: await resolveDriveToken(context, input.resource, input.requiredScopes);
	if (!token) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"No scoped Google Drive connection is available for this PDF",
		);
	}
	const fetchImpl = dependencies.fetchImpl ?? fetch;
	const requestTimeoutMs =
		dependencies.requestTimeoutMs ?? DRIVE_REQUEST_TIMEOUT_MS;
	const bodyIdleTimeoutMs =
		dependencies.bodyIdleTimeoutMs ?? PDF_BODY_IDLE_TIMEOUT_MS;
	const metadata = await readMetadata(
		fetchImpl,
		input.resource.providerResourceId,
		token,
		requestTimeoutMs,
	);
	const response = await withDeadline(
		fetchImpl(mediaUrl(metadata.id), {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/pdf",
			},
			signal: AbortSignal.timeout(requestTimeoutMs),
		}),
		requestTimeoutMs,
		"Google Drive PDF request timed out",
	);
	if (!response.ok) throw driveReadError(response.status);
	const bytes = await readBoundedPdf(response, bodyIdleTimeoutMs);
	const checkedMetadata = await readMetadata(
		fetchImpl,
		input.resource.providerResourceId,
		token,
		requestTimeoutMs,
	);
	if (
		checkedMetadata.version !== metadata.version ||
		checkedMetadata.modifiedTime !== metadata.modifiedTime
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Google Drive PDF changed during the read; retry for one consistent revision",
		);
	}
	const convert =
		dependencies.convert ??
		((file: { name: string; blob: Blob }) =>
			convertDocumentToMarkdown(
				context.env,
				{ organizationId: input.resource.organizationId, surface: "drive-pdf" },
				file,
			));
	const converted = await convert({
		name: metadata.name,
		blob: new Blob([bytes], { type: "application/pdf" }),
	}).catch((error: unknown) => {
		if (error instanceof DocumentConversionFailed)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"PDF text conversion failed",
			);
		throw error;
	});
	const { body } = splitConvertedPdf(converted.data, metadata.name);
	const allPages = splitPdfPages(body);
	const pages = allPages
		.filter((page) => page.page >= input.pageStart)
		.slice(0, input.pageLimit)
		.map((page) => {
			const text = page.text.slice(
				input.charOffset,
				input.charOffset + PAGE_MAX_CHARS,
			);
			const nextCharOffset =
				input.charOffset + text.length < page.text.length
					? input.charOffset + text.length
					: null;
			return {
				page: page.page,
				text,
				truncated: nextCharOffset !== null,
				nextCharOffset,
			};
		});
	return {
		resourceId: input.resource.id,
		providerResourceId: metadata.id,
		fileName: metadata.name,
		mimeType: "application/pdf",
		modifiedTime: metadata.modifiedTime,
		version: metadata.version,
		sha256: await sha256Hex(bytes),
		sizeBytes: bytes.byteLength,
		totalPages: allPages.length,
		pages,
		hasMorePages: allPages.some(
			(page) => page.page >= input.pageStart + input.pageLimit,
		),
	};
}
