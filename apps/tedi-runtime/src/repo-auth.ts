import {
	getTediRuntimeEncryptedSecret,
	getTediRuntimeRepoConfig,
} from "@tedix/db/queries/tedi-runtime-bootstrap";
import { decryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { parseRepoUrl } from "./repo-url";

export interface RepoAuthDeps {
	db: Parameters<typeof getTediRuntimeRepoConfig>[0];
	/** Base64-encoded SECRETS_MASTER_KEY, or undefined when not bound. */
	masterKey: string | undefined;
}

/**
 * Shared config+auth resolution for the git-backed native tier: the
 * same D1 `repo_config` row and `GITHUB_PAT` tedi secret `runRepoLoad`
 * reads, exposed for clone and read flows. Returns a structured error
 * object (never throws) on any missing piece.
 */
export async function loadRepoAuth(
	deps: RepoAuthDeps,
	tediId: string,
): Promise<
	| { ok: true; owner: string; repo: string; branch?: string; token: string }
	| { ok: false; error: string }
> {
	let repoUrl: string | null = null;
	let branch: string | undefined;
	try {
		const repoConfig = await getTediRuntimeRepoConfig(deps.db, tediId);
		if (repoConfig) {
			const parsed: unknown = JSON.parse(repoConfig);
			if (parsed && typeof parsed === "object") {
				const c = parsed as Record<string, unknown>;
				if (typeof c.repoUrl === "string" && c.repoUrl.trim()) {
					repoUrl = c.repoUrl;
					branch = typeof c.branch === "string" ? c.branch : undefined;
				}
			}
		}
	} catch {
		return { ok: false, error: "repo_config_read_failed" };
	}
	if (!repoUrl) return { ok: false, error: "no_repo_config" };
	const parsed = parseRepoUrl(repoUrl);
	if (!parsed) return { ok: false, error: "invalid_repo_url" };

	let token: string | null = null;
	if (deps.masterKey) {
		try {
			const encryptedValue = await getTediRuntimeEncryptedSecret(
				deps.db,
				tediId,
				"GITHUB_PAT",
			);
			if (encryptedValue) {
				token = await decryptTediSecret(deps.masterKey, tediId, encryptedValue);
			}
		} catch {
			console.warn(`[repo git] failed to load GITHUB_PAT for tedi ${tediId}`);
		}
	}
	if (!token) return { ok: false, error: "no_github_pat" };
	return { ok: true, owner: parsed.owner, repo: parsed.repo, branch, token };
}
