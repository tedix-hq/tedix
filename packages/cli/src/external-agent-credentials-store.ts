import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type CachedAgentCredential,
	type ExternalAgentStoreOptions,
	resolveStoreDir,
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
} from "./external-agent-store";

export function credentialPath(
	workspace: string,
	binding: string,
	options?: ExternalAgentStoreOptions,
): string {
	const slot = createHash("sha256").update(workspace).digest("hex");
	return join(
		resolveStoreDir(options),
		"agent-session-tokens",
		slot,
		`${binding}.json`,
	);
}

export function readCredential(
	workspace: string,
	binding: string,
	options?: ExternalAgentStoreOptions,
): CachedAgentCredential | undefined {
	const credential = readStoredCredential(workspace, binding, options);
	return credential && credential.validUntil > Date.now()
		? credential
		: undefined;
}

/** The stored credential for this binding, usable or not. */
export function readStoredCredential(
	workspace: string,
	binding: string,
	options?: ExternalAgentStoreOptions,
): CachedAgentCredential | undefined {
	let value: unknown;
	try {
		value = JSON.parse(
			readFileSync(credentialPath(workspace, binding, options), "utf8"),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		if (error instanceof SyntaxError)
			throw new Error("Invalid session credential file");
		throw error;
	}
	if (
		!isRecord(value) ||
		value.version !== 1 ||
		value.binding !== binding ||
		typeof value.accessToken !== "string" ||
		!value.accessToken ||
		typeof value.expiresAt !== "number" ||
		!Number.isFinite(value.expiresAt)
	)
		throw new Error("Invalid session credential file");
	if (
		typeof value.validUntil !== "number" ||
		!Number.isFinite(value.validUntil)
	)
		return undefined;
	return {
		binding,
		accessToken: value.accessToken,
		expiresAt: value.expiresAt,
		validUntil: value.validUntil,
	};
}

export function writeCredential(
	workspace: string,
	credential: CachedAgentCredential,
	options?: ExternalAgentStoreOptions,
): void {
	const path = credentialPath(workspace, credential.binding, options);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(
			temp,
			JSON.stringify({
				version: 1,
				...credential,
			}),
			{ mode: 0o600, flag: "wx" },
		);
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

// Credential secrets stay outside profile/session objects exposed by status commands.
export function credentialBinding(
	profile: StoredExternalAgentProfile,
	{ openedAt: _openedAt, ...session }: StoredExternalAgentSession,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				profile.organizationId,
				profile.principalId,
				// Retired apiKeyId and rawApiKey slots stay so existing credential
				// cache bindings keep their names.
				"",
				null,
				profile.aihClient?.clientId,
				profile.aihClient?.clientSecret,
				profile.credentialSource ?? "stored",
				profile.mcpUrl,
				[...profile.scopes].sort(),
				session,
			]),
		)
		.digest("hex");
}
