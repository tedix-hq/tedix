import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CLI_VERSION, IS_STANDALONE_BUILD } from "./shared";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type CachedAgentCredential,
	credentialUsableUntil,
	type ExternalAgentStoreOptions,
	MINIMUM_SESSION_STORE_CLI_VERSION,
	requireSessionStoreVersion,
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
	return credential && credentialUsableUntil(credential) > Date.now()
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
	if (typeof value.minimumCliVersion !== "string")
		throw new Error("Missing session credential CLI version");
	requireSessionStoreVersion(value.minimumCliVersion);
	const credential: CachedAgentCredential = {
		binding,
		accessToken: value.accessToken,
		expiresAt: value.expiresAt,
		...(typeof value.validUntil === "number" &&
		Number.isFinite(value.validUntil)
			? { validUntil: value.validUntil }
			: {}),
	};
	return credential;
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
				minimumCliVersion: IS_STANDALONE_BUILD
					? MINIMUM_SESSION_STORE_CLI_VERSION
					: CLI_VERSION,
				...credential,
			}),
			{ mode: 0o600, flag: "wx" },
		);
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Never reuse or copy legacy tokens. Keep unexpired entries for older readers. */
export function pruneCompanionCredentials(
	options?: ExternalAgentStoreOptions,
): number {
	const path = join(
		resolveStoreDir(options),
		"external-agent-credentials.json",
	);
	if (!existsSync(path)) return 0;
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new Error(
			"Could not read the companion credential file for expiry cleanup",
		);
	}
	if (!isRecord(value)) throw new Error("Invalid companion credential file");
	const retained: Record<string, Record<string, unknown>> = {};
	let count = 0;
	for (const [slot, entries] of Object.entries(value)) {
		if (!isRecord(entries))
			throw new Error("Invalid companion credential entries");
		for (const [binding, entry] of Object.entries(entries)) {
			if (
				!isRecord(entry) ||
				typeof entry.expiresAt !== "number" ||
				!Number.isFinite(entry.expiresAt)
			)
				throw new Error("Invalid companion credential expiry");
			if (entry.expiresAt > Date.now()) {
				(retained[slot] ??= {})[binding] = entry;
				count++;
			}
		}
	}
	if (count === 0) rmSync(path);
	else {
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temp, JSON.stringify(retained), {
				mode: 0o600,
				flag: "wx",
			});
			renameSync(temp, path);
		} finally {
			rmSync(temp, { force: true });
		}
	}
	return count;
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
