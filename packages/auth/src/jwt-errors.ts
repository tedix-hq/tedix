export class TokenValidationError extends Error {
	constructor(
		message: string,
		public readonly code: string,
		public readonly cause?: unknown,
	) {
		super(message);
		this.name = "TokenValidationError";
	}
}

export function mapTokenError(error: unknown): never {
	if (error instanceof TokenValidationError) throw error;

	const msg = error instanceof Error ? error.message : String(error);
	const name = error instanceof Error ? error.name : "";

	if (
		name === "JWTExpired" ||
		msg.includes("expired") ||
		msg.includes('"exp" claim')
	) {
		throw new TokenValidationError("Token has expired", "TOKEN_EXPIRED", error);
	}
	if (
		name === "JWTClaimValidationFailed" ||
		msg.includes("audience") ||
		msg.includes("issuer") ||
		msg.includes("claim")
	) {
		throw new TokenValidationError(
			`Token claim validation failed: ${msg}`,
			"CLAIM_VALIDATION_FAILED",
			error,
		);
	}
	if (name === "JWSSignatureVerificationFailed" || msg.includes("signature")) {
		throw new TokenValidationError(
			"Token signature verification failed",
			"SIGNATURE_INVALID",
			error,
		);
	}

	throw new TokenValidationError(
		`Token validation failed: ${msg}`,
		"VALIDATION_FAILED",
		error,
	);
}
