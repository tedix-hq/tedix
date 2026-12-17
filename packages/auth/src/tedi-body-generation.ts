export const TEDI_BODY_GENERATION_TOKEN_BYTES = 32;

export const TEDI_BODY_GENERATION_STATUSES = [
	"armed",
	"starting",
	"ready",
	"failed",
	"terminated",
	"expired",
] as const;
export type TediBodyGenerationStatus =
	(typeof TEDI_BODY_GENERATION_STATUSES)[number];

// `agent` is the Agent-runtime body kind (mirrors runtime_kind='agent').
export const TEDI_BODY_KINDS = ["agent", "workstation"] as const;
export type TediBodyKind = (typeof TEDI_BODY_KINDS)[number];

export interface TediBodyGenerationCredential {
	generationId: string;
	token: string;
	tokenHash: string;
	tokenExpiresAt: string;
}

function base64Url(bytes: Uint8Array): string {
	const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join(
		"",
	);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/g, "");
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}

export async function hashTediBodyGenerationToken(
	token: string,
): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(token),
	);
	return bytesToHex(new Uint8Array(digest));
}

export async function createTediBodyGenerationCredential(
	params: {
		generationId?: string;
		now?: Date;
		randomBytes?: Uint8Array;
		tokenTtlMs?: number;
	} = {},
): Promise<TediBodyGenerationCredential> {
	const bytes =
		params.randomBytes ??
		crypto.getRandomValues(new Uint8Array(TEDI_BODY_GENERATION_TOKEN_BYTES));
	const token = `tbg_${base64Url(bytes)}`;
	const now = params.now ?? new Date();
	const tokenTtlMs = params.tokenTtlMs ?? 10 * 60 * 1000;
	return {
		generationId: params.generationId ?? crypto.randomUUID(),
		token,
		tokenHash: await hashTediBodyGenerationToken(token),
		tokenExpiresAt: new Date(now.getTime() + tokenTtlMs).toISOString(),
	};
}

export async function verifyTediBodyGenerationToken(params: {
	expectedHash: string | null | undefined;
	token: string | null | undefined;
	tokenExpiresAt: string | null | undefined;
	now?: Date;
}): Promise<boolean> {
	if (!params.expectedHash || !params.token || !params.tokenExpiresAt) {
		return false;
	}
	const expiresAt = new Date(params.tokenExpiresAt).getTime();
	const now = (params.now ?? new Date()).getTime();
	if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
	// This compare is not constant-time; generation tokens are short-lived body
	// boot credentials, not reusable operator secrets.
	return (
		(await hashTediBodyGenerationToken(params.token)) === params.expectedHash
	);
}
