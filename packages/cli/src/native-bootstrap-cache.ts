/**
 * Local cache of a gateway's native Work bootstrap (`get_info` catalog routes
 * and organization context) plus the native tool name each Work callable
 * resolved to.
 *
 * Every `tedix work` verb is a new process, so without it each verb pays a
 * `get_info` round trip (about 1-1.5 s on Connect) before its catalog checks.
 * The cached bootstrap passes the same checks as a fresh one. A write trusts a
 * cached catalog descriptor for five minutes; a read keeps it as long as the
 * bootstrap, and fetches it again when the server refuses its shape. Server
 * authorization and mutation state checks still run on every invocation.
 */
import { createHash } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type CredentialStoreOpts,
	credentialDirectory,
} from "./credential-store";

/** How long a bootstrap answer is reused. */
export const NATIVE_BOOTSTRAP_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** How long a write trusts a cached tool descriptor. */
export const NATIVE_DESCRIPTOR_CACHE_TTL_MS = 5 * 60 * 1000;

interface NativeResolution {
	at: number;
	/** The describe route that answered; another route makes this a miss. */
	describedBy: string;
	detail: unknown;
}

export interface NativeBootstrapEntry {
	/** Raw `get_info` fields; re-validated on every read. */
	bootstrap: { nativeContext: unknown; nativeCatalog: unknown };
	/** Native tool name per Work callable, from the last verified resolution. */
	tools: Record<string, string>;
	resolutions?: Record<string, NativeResolution>;
}

export interface NativeBootstrapCache {
	read(key: string): NativeBootstrapEntry | undefined;
	write(key: string, entry: NativeBootstrapEntry): void;
	forget(key: string): void;
}

/** A runner connection serves one session. Keep its catalog off the shared
 * file so concurrent runs don't parse and rewrite every other session's
 * schemas on the lease worker's event loop. Descriptor TTLs still apply. */
export function connectionNativeBootstrapCache(): NativeBootstrapCache {
	let cached:
		| { key: string; at: number; entry: NativeBootstrapEntry }
		| undefined;
	return {
		read(key) {
			if (cached?.key !== key) return;
			const age = Date.now() - cached.at;
			if (age >= 0 && age < NATIVE_BOOTSTRAP_CACHE_TTL_MS) return cached.entry;
			cached = undefined;
		},
		write(key, entry) {
			const at =
				cached?.key === key && cached.entry.bootstrap === entry.bootstrap
					? cached.at
					: Date.now();
			cached = { key, at, entry };
		},
		forget(key) {
			if (cached?.key === key) cached = undefined;
		},
	};
}

/**
 * File-backed cache in the CLI credential directory; every failure is a miss.
 * One small file per key: each external-agent session has its own key, and a
 * shared file made every command parse every session's tool schemas.
 */
export function fileNativeBootstrapCache(
	opts?: CredentialStoreOpts & { now?: () => number },
): NativeBootstrapCache {
	const now = opts?.now ?? Date.now;
	const directory = () =>
		join(credentialDirectory(opts), "mcp-native-bootstrap");
	const path = (key: string) =>
		join(
			directory(),
			`${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`,
		);
	const load = (
		key: string,
	): (NativeBootstrapEntry & { at: number }) | undefined => {
		try {
			const entry = JSON.parse(readFileSync(path(key), "utf8"));
			const age = now() - entry.at;
			return entry.key === key &&
				age >= 0 &&
				age <= NATIVE_BOOTSTRAP_CACHE_TTL_MS &&
				isRecord(entry.bootstrap) &&
				isRecord(entry.tools)
				? entry
				: undefined;
		} catch {
			return undefined;
		}
	};
	/** Files of sessions that ended; nothing reads them again. */
	const removeExpired = () => {
		for (const name of readdirSync(directory())) {
			const file = join(directory(), name);
			if (now() - statSync(file).mtimeMs > NATIVE_BOOTSTRAP_CACHE_TTL_MS)
				rmSync(file, { force: true });
		}
		rmSync(`${directory()}.json`, { force: true });
	};
	return {
		read(key) {
			const entry = load(key);
			if (!entry) return undefined;
			const tools = Object.fromEntries(
				Object.entries(entry.tools).filter(
					(pair): pair is [string, string] => typeof pair[1] === "string",
				),
			);
			return {
				bootstrap: entry.bootstrap,
				tools,
				resolutions: entry.resolutions,
			};
		},
		write(key, entry) {
			try {
				const previous = load(key);
				// Recording another tool name keeps the bootstrap's original age; a
				// fresh answer that replaces an expired entry starts a new one.
				const at =
					previous &&
					JSON.stringify(previous.bootstrap) === JSON.stringify(entry.bootstrap)
						? previous.at
						: now();
				mkdirSync(directory(), { recursive: true, mode: 0o700 });
				const temporary = `${path(key)}.${process.pid}.tmp`;
				writeFileSync(temporary, JSON.stringify({ key, at, ...entry }), {
					mode: 0o600,
				});
				renameSync(temporary, path(key));
				if (!previous) removeExpired();
			} catch {
				// Caching is best effort.
			}
		},
		forget(key) {
			try {
				rmSync(path(key), { force: true });
			} catch {
				// Caching is best effort.
			}
		},
	};
}
