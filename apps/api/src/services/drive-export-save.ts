import { z } from "zod";
import type {
	SaveExportToDriveInput,
	SaveExportToDriveOutputSchema,
} from "@tedix/api-contract/schemas/drive-export-save";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { fetchNamedConnection } from "../rpc/routers/connections/connection-candidates";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";

/** Either scope lets Tedix create a file in the person's Drive. */
const DRIVE_CREATE_SCOPES = [
	"https://www.googleapis.com/auth/drive.file",
	"https://www.googleapis.com/auth/drive",
];

const ONEDRIVE_CREATE_SCOPES = [
	"Files.ReadWrite",
	"https://graph.microsoft.com/Files.ReadWrite",
];

const createdFileSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	webViewLink: z.url().optional(),
});

const oneDriveFileSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	webUrl: z.url({ protocol: /^https$/ }),
});

type Dependencies = {
	resolveToken?: () => Promise<{ accessToken: string; scopes?: string[] }>;
	fetchImpl?: typeof fetch;
};

function exportBytes(content: SaveExportToDriveInput["content"]): Uint8Array {
	const bytes =
		content.encoding === "text"
			? new TextEncoder().encode(content.text)
			: Uint8Array.from(atob(content.data), (char) => char.charCodeAt(0));
	if (bytes.byteLength > OS_OUTPUT_CONTENT_MAX_BYTES)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This file is too large to save to a drive.",
		);
	return bytes;
}

/**
 * The personal connection lookup checks ownership, the pinned grant, and
 * whether access is limited to selected files or folders.
 */
async function ownDriveToken(
	context: BaseContext,
	input: SaveExportToDriveInput,
	driveName: string,
) {
	if (context.authType !== "user" || context.tediId || !context.user?.sub)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in person can save to their own drive.",
		);
	const token = await fetchNamedConnection(
		context,
		{ userId: context.user.sub },
		input.provider,
		input.connectionInstanceId,
	);
	if (!token?.accessToken)
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Connect your ${driveName} account in My accounts (/account/connections) first.`,
		);
	return token;
}

/** Save one exported file to the top folder of the person's own drive. */
export async function saveDriveExport(
	context: BaseContext,
	input: SaveExportToDriveInput,
	deps: Dependencies = {},
): Promise<z.infer<typeof SaveExportToDriveOutputSchema>> {
	const bytes = exportBytes(input.content);
	const oneDrive = input.provider === "microsoft-graph-files";
	const driveName = oneDrive ? "OneDrive" : "Google Drive";
	const createScopes = oneDrive ? ONEDRIVE_CREATE_SCOPES : DRIVE_CREATE_SCOPES;
	const token = deps.resolveToken
		? await deps.resolveToken()
		: await ownDriveToken(context, input, driveName);
	if (!token.scopes?.some((scope) => createScopes.includes(scope)))
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Your ${driveName} connection can only read files. Reconnect it and allow Tedix to create files.`,
		);
	const fetchImpl = deps.fetchImpl ?? fetch;
	const response = oneDrive
		? await uploadToOneDrive(input, bytes, token.accessToken, fetchImpl)
		: await uploadToGoogleDrive(input, bytes, token.accessToken, fetchImpl);
	if (!response.ok) {
		await response.body?.cancel();
		throw createError(
			response.status === 401 || response.status === 403
				? ErrorCodes.FORBIDDEN
				: ErrorCodes.BAD_GATEWAY,
			`${driveName} did not save the file (HTTP ${response.status}).`,
		);
	}

	const result: unknown = await response.json().catch(() => null);
	if (oneDrive) {
		const created = oneDriveFileSchema.safeParse(result);
		if (created.success)
			return {
				fileId: created.data.id,
				name: created.data.name,
				url: created.data.webUrl,
			};
	} else {
		const created = createdFileSchema.safeParse(result);
		if (created.success)
			return {
				fileId: created.data.id,
				name: created.data.name,
				url:
					created.data.webViewLink ??
					`https://drive.google.com/file/d/${encodeURIComponent(created.data.id)}/view`,
			};
	}
	throw createError(
		ErrorCodes.BAD_GATEWAY,
		`${driveName} saved the file but did not say where.`,
	);
}

function uploadToGoogleDrive(
	input: SaveExportToDriveInput,
	bytes: Uint8Array,
	accessToken: string,
	fetchImpl: typeof fetch,
): Promise<Response> {
	const boundary = `tedix-${crypto.randomUUID()}`;
	const body = new Blob([
		`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
		JSON.stringify({ name: input.fileName, mimeType: input.mimeType }),
		`\r\n--${boundary}\r\nContent-Type: ${input.mimeType}\r\n\r\n`,
		bytes,
		`\r\n--${boundary}--`,
	]);
	return fetchImpl(
		"https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": `multipart/related; boundary=${boundary}`,
			},
			body,
			signal: AbortSignal.timeout(30_000),
			redirect: "manual",
		},
	);
}

function uploadToOneDrive(
	input: SaveExportToDriveInput,
	bytes: Uint8Array,
	accessToken: string,
	fetchImpl: typeof fetch,
): Promise<Response> {
	const fileName = input.fileName
		.toWellFormed()
		.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
		.replace(/\.+$/, "_");
	// PUT defaults to replacing a file with the same name.
	return fetchImpl(
		`https://graph.microsoft.com/v1.0/me/drive/root:/${encodeURIComponent(fileName)}:/content?@microsoft.graph.conflictBehavior=rename`,
		{
			method: "PUT",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": input.mimeType,
			},
			body: new Blob([bytes]),
			signal: AbortSignal.timeout(30_000),
			redirect: "manual",
		},
	);
}
