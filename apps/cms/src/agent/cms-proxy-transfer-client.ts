import { cmsApiBaseUrl, type CmsProxyContext } from "./cms-proxy-runtime";
import { transferAuthHeaders } from "./cms-proxy-transfer-access";
import { verifiedFileStream } from "./cms-proxy-transfer-files";

export async function requestTransfer(
	ctx: CmsProxyContext,
	method: string,
	path: string,
	body?: Uint8Array<ArrayBuffer>,
	idempotencyKey?: string,
): Promise<Response> {
	const response = await ctx.cmsDispatch!.fetch(
		new Request(`${cmsApiBaseUrl(ctx)}/admin/transfer/${path}`, {
			method,
			headers: {
				...transferAuthHeaders(ctx),
				Accept: "application/json",
				...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
				...(body
					? {
							"Content-Type":
								path === "imports"
									? "application/json"
									: "application/octet-stream",
							"Content-Length": String(body.byteLength),
						}
					: {}),
			},
			body: body?.buffer,
		}),
	);
	if (!response.ok)
		throw new Error(`Emdash transfer request failed (${response.status})`);
	return response;
}

export async function requestTransferData(
	ctx: CmsProxyContext,
	method: string,
	path: string,
	body?: Uint8Array<ArrayBuffer>,
	idempotencyKey?: string,
): Promise<Record<string, unknown>> {
	const response = await requestTransfer(
		ctx,
		method,
		path,
		body,
		idempotencyKey,
	);
	return responseData(response);
}

async function responseData(
	response: Response,
): Promise<Record<string, unknown>> {
	const value: unknown = await response.json();
	if (
		!value ||
		typeof value !== "object" ||
		!("data" in value) ||
		!value.data ||
		typeof value.data !== "object"
	) {
		throw new Error("Invalid Emdash transfer response");
	}
	return value.data as Record<string, unknown>;
}

export async function uploadTransferFile(
	ctx: CmsProxyContext,
	path: string,
	source: Response,
	expected: { bytes: number; sha256: string },
): Promise<Record<string, unknown>> {
	const verified = verifiedFileStream(source, expected);
	const response = await ctx.cmsDispatch!.fetch(
		new Request(`${cmsApiBaseUrl(ctx)}/admin/transfer/${path}`, {
			method: "PUT",
			headers: {
				...transferAuthHeaders(ctx),
				Accept: "application/json",
				"Content-Type": "application/octet-stream",
				"Content-Length": String(expected.bytes),
			},
			body: verified.body,
			duplex: "half",
		} as RequestInit & { duplex: "half" }),
	);
	if (!response.ok)
		throw new Error(`Emdash transfer request failed (${response.status})`);
	verified.assertVerified();
	return responseData(response);
}
