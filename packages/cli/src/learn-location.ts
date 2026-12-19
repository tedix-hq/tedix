import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { normalizeGitOrigin } from "./agent-context-git";
import type { OrganizationTarget } from "./agent-context-targets";
import type { ParsedSession } from "./learn-sessions";

export type Location =
	| { kind: "repo"; origin: string; repository: string }
	| { kind: "none" }
	| { kind: "unknown" };

function gitOrigin(directory: string): string | null | undefined {
	try {
		execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: directory,
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		});
	} catch {
		return null;
	}
	try {
		return execFileSync("git", ["remote", "get-url", "origin"], {
			cwd: directory,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		}).trim();
	} catch {
		return undefined;
	}
}

/** Where a session ran: a repository (by origin), no repository, or unknown. */
function locate(
	session: Pick<ParsedSession, "cwd" | "origin">,
	originOf: (directory: string) => string | null | undefined = gitOrigin,
): Location {
	const repo = (origin: string): Location => {
		const normalized = normalizeGitOrigin(origin);
		return {
			kind: "repo",
			origin: normalized,
			repository: basename(normalized) || normalized,
		};
	};
	if (session.origin) return repo(session.origin);
	if (!session.cwd) return { kind: "unknown" };
	// A removed Claude Code worktree still names its checkout.
	const marker = session.cwd.indexOf("/.claude/worktrees/");
	const directory =
		!existsSync(session.cwd) && marker > 0
			? session.cwd.slice(0, marker)
			: session.cwd;
	if (!existsSync(directory)) return { kind: "unknown" };
	const origin = originOf(directory);
	if (origin === null) return { kind: "none" };
	if (!origin) return { kind: "unknown" };
	return repo(origin);
}

/** `locate`, cached per (origin, cwd) so each checkout is asked once. */
export function sessionLocator(
	originOf?: (directory: string) => string | null | undefined,
): (session: Pick<ParsedSession, "cwd" | "origin">) => Location {
	const cache = new Map<string, Location>();
	return (session) => {
		const key = `${session.origin ?? ""}\n${session.cwd ?? ""}`;
		const location = cache.get(key) ?? locate(session, originOf);
		cache.set(key, location);
		return location;
	};
}

export interface Unrouted {
	unboundRepository: Record<string, number>;
	unknownLocation: number;
	noDefaultOrganization: number;
}

export function emptyUnrouted(): Unrouted {
	return {
		unboundRepository: {},
		unknownLocation: 0,
		noDefaultOrganization: 0,
	};
}

export function targetKey(target: OrganizationTarget): string {
	return `${target.workspace}/${target.organization ?? target.org}`;
}

/**
 * The organization a located session belongs to: its repository's binding, or
 * the default organization outside a repository. Anything else is counted in
 * `unrouted` (by `weight`) and gets no target; an organization is never guessed.
 */
export function routedTarget(
	location: Location,
	input: {
		targets: Map<string, OrganizationTarget>;
		defaultTarget: OrganizationTarget | undefined;
	},
	unrouted: Unrouted,
	weight: number,
): OrganizationTarget | undefined {
	if (location.kind === "repo") {
		const target = input.targets.get(location.origin);
		if (!target)
			unrouted.unboundRepository[location.repository] =
				(unrouted.unboundRepository[location.repository] ?? 0) + weight;
		return target;
	}
	if (location.kind === "none") {
		if (!input.defaultTarget) unrouted.noDefaultOrganization += weight;
		return input.defaultTarget;
	}
	unrouted.unknownLocation += weight;
	return undefined;
}
