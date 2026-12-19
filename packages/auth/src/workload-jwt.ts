export type WorkloadJwtPayload = Record<string, unknown> & {
	aud?: string | string[];
	exp?: number;
	iat?: number;
	iss?: string;
	jti?: string;
	sub?: string;
};

function b64decode(value: string): Uint8Array {
	const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
	const binary = atob(
		normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="),
	);
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function parseWorkloadJwt(token: string) {
	const parts = token.split(".");
	if (parts.length !== 3) throw new Error("JWT must have three parts");
	const [header, payload, signature] = parts as [string, string, string];
	return {
		header: JSON.parse(new TextDecoder().decode(b64decode(header))) as Record<
			string,
			unknown
		>,
		payload: JSON.parse(
			new TextDecoder().decode(b64decode(payload)),
		) as WorkloadJwtPayload,
		signingInput: new TextEncoder().encode(`${header}.${payload}`),
		signature: b64decode(signature),
	};
}
