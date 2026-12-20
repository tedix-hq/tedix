export interface ExternalIdentity {
	provider: string;
	issuer: string;
	subject: string;
}

function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === "/") end -= 1;
	return value.slice(0, end);
}

export function normalizeExternalIdentity(
	identity: ExternalIdentity,
): ExternalIdentity {
	const provider = identity.provider.trim().toLowerCase();
	const issuer = trimTrailingSlashes(identity.issuer.trim());
	const subject = identity.subject.trim();
	if (!provider || !issuer || !subject) {
		throw new Error(
			"External identity provider, issuer, and subject are required",
		);
	}
	return { provider, issuer, subject };
}
