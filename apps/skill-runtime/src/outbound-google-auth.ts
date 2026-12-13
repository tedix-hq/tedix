interface CachedGoogleToken {
	token: string;
	expiresAt: number;
	principal: string;
}

let googleTokenCache: CachedGoogleToken | null = null;

function base64url(value: string | ArrayBuffer): string {
	const bytes =
		typeof value === "string"
			? new TextEncoder().encode(value)
			: new Uint8Array(value);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export async function getGoogleAccessToken(
	serviceAccountKeyJson: string,
): Promise<string> {
	const serviceAccount = JSON.parse(serviceAccountKeyJson) as {
		client_email?: string;
		private_key?: string;
	};
	if (!serviceAccount.client_email || !serviceAccount.private_key) {
		throw new Error(
			"GOOGLE_SERVICE_ACCOUNT_KEY is missing client_email or private_key",
		);
	}

	const now = Math.floor(Date.now() / 1000);
	if (
		googleTokenCache?.principal === serviceAccount.client_email &&
		googleTokenCache.expiresAt - 60 > now
	) {
		return googleTokenCache.token;
	}

	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const payload = base64url(
		JSON.stringify({
			iss: serviceAccount.client_email,
			scope: "https://www.googleapis.com/auth/cloud-platform",
			aud: "https://oauth2.googleapis.com/token",
			iat: now,
			exp: now + 3600,
		}),
	);
	const pem = serviceAccount.private_key
		.replace(/-----(?:BEGIN|END) PRIVATE KEY-----/g, "")
		.replace(/\s/g, "");
	const keyBytes = Uint8Array.from(atob(pem), (character) =>
		character.charCodeAt(0),
	);
	const key = await crypto.subtle.importKey(
		"pkcs8",
		keyBytes,
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
	const unsigned = `${header}.${payload}`;
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		key,
		new TextEncoder().encode(unsigned),
	);
	const assertion = `${unsigned}.${base64url(signature)}`;
	const response = await fetch("https://oauth2.googleapis.com/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion,
		}),
		redirect: "manual",
	});
	const body = (await response.json()) as {
		access_token?: string;
		expires_in?: number;
		error?: string;
		error_description?: string;
	};
	if (!response.ok || !body.access_token) {
		throw new Error(
			`Google service-account token exchange failed: ${body.error_description ?? body.error ?? response.status}`,
		);
	}
	googleTokenCache = {
		token: body.access_token,
		expiresAt: now + (body.expires_in ?? 3600),
		principal: serviceAccount.client_email,
	};
	return body.access_token;
}

/** The platform project named in the service-account key, when readable. */
export function serviceAccountProjectId(
	key: string | null | undefined,
): string | null {
	if (!key) return null;
	try {
		const projectId = (JSON.parse(key) as { project_id?: unknown }).project_id;
		return typeof projectId === "string" && projectId ? projectId : null;
	} catch {
		// The token exchange reports a malformed key without echoing it.
		return null;
	}
}
