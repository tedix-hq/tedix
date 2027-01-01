import { WorkerEntrypoint } from "cloudflare:workers";
import {
	type RepoCommitPrivateScanEnv,
	scanRepoCommitPrivateRules,
} from "./repo-commit-private-scan";

/**
 * The private customer scan for the cloud publisher. RPC only: the rules stay in
 * this Worker, and the answer names no path, rule or value.
 */
export class PrivateScanEntrypoint extends WorkerEntrypoint<RepoCommitPrivateScanEnv> {
	scan(input: {
		orgId: string;
		message: string;
		changes: Array<{ path: string; content: string | null }>;
	}): { ok: boolean } {
		return {
			ok: scanRepoCommitPrivateRules(this.env, {
				...input,
				owner: "tedix-hq",
				repo: "tedix",
			}).ok,
		};
	}
}
