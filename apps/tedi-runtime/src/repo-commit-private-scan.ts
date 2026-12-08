/**
 * The private customer scan for tedi commits to the canonical repository.
 *
 * A human push to tedix-hq/tedix fails closed without the private rules
 * (scripts/oss/secret-scan.ts). A tedi commit gets the same requirement here,
 * in tedi-runtime's own code, never in the workstation container: the
 * container runs the proposed tree's code, and every organization's tedis
 * share its image. The rules live in two tedi-runtime ops secrets:
 * `TEDIX_PRIVATE_SCAN_RULES_JSON` (the same `{rules:[...]}` file a maintainer
 * checkout points at) and `TEDIX_PRIVATE_SCAN_ORG_ID`, the one organization
 * whose tedis may commit to the canonical repository. Rules are read only for
 * that organization and that repository; anything else on the canonical
 * repository is refused. Findings name the path, line and rule, never the
 * matched value; a path that itself matches is named by its position.
 */

export interface RepoCommitPrivateScanEnv {
	TEDIX_PRIVATE_SCAN_RULES_JSON?: string;
	TEDIX_PRIVATE_SCAN_ORG_ID?: string;
}

export type RepoCommitPrivateScanVerdict =
	| { ok: true; applied: boolean }
	| { ok: false; error: string; findings?: string[] };

const CANONICAL = { owner: "tedix-hq", repo: "tedix" } as const;

export function isCanonicalTedixRepo(owner: string, repo: string): boolean {
	return (
		owner.toLowerCase() === CANONICAL.owner &&
		repo.toLowerCase().replace(/\.git$/, "") === CANONICAL.repo
	);
}

function parseRules(
	json: string | undefined,
): Array<{ name: string; pattern: RegExp }> | null {
	if (!json?.trim()) return null;
	try {
		const file: unknown = JSON.parse(json);
		const rules =
			file && typeof file === "object"
				? (file as { rules?: unknown }).rules
				: undefined;
		if (!Array.isArray(rules) || rules.length === 0) return null;
		return rules.map((entry, index) => {
			const rule = entry as {
				rule?: unknown;
				pattern?: unknown;
				flags?: unknown;
			};
			if (typeof rule.pattern !== "string" || !rule.pattern)
				throw new Error("invalid rule");
			return {
				name:
					typeof rule.rule === "string" && rule.rule
						? rule.rule
						: `rule-${index}`,
				// A stateful g/y flag would make test() skip matches between lines.
				pattern: new RegExp(
					rule.pattern,
					typeof rule.flags === "string"
						? rule.flags.replaceAll(/[gy]/g, "")
						: undefined,
				),
			};
		});
	} catch {
		return null;
	}
}

export function scanRepoCommitPrivateRules(
	env: RepoCommitPrivateScanEnv,
	input: {
		orgId: string | null | undefined;
		owner: string;
		repo: string;
		message: string;
		changes: Array<{ path: string; content: string | null }>;
	},
): RepoCommitPrivateScanVerdict {
	if (!isCanonicalTedixRepo(input.owner, input.repo))
		return { ok: true, applied: false };
	const authorizedOrg = env.TEDIX_PRIVATE_SCAN_ORG_ID?.trim();
	if (!authorizedOrg || !input.orgId || input.orgId !== authorizedOrg)
		return { ok: false, error: "private_scan_org_not_authorized" };
	const rules = parseRules(env.TEDIX_PRIVATE_SCAN_RULES_JSON);
	if (!rules) return { ok: false, error: "private_scan_rules_unavailable" };
	const findings: string[] = [];
	const scan = (label: string, text: string) => {
		for (const [index, line] of text.split("\n").entries())
			for (const rule of rules)
				if (rule.pattern.test(line))
					findings.push(`${label}:${index + 1} [${rule.name}]`);
	};
	// The path itself publishes, like a human push's tracked path. A path that
	// matches is the value, so its findings name the change's position instead;
	// refusals reach approval notes and notifications.
	for (const [index, change] of input.changes.entries()) {
		const pathMatches = rules.some((rule) => rule.pattern.test(change.path));
		const label = pathMatches ? `changed file ${index + 1}` : change.path;
		if (pathMatches) scan(`${label} path`, change.path);
		if (change.content !== null) scan(label, change.content);
	}
	scan("commit message", input.message);
	return findings.length
		? { ok: false, error: "private_scan_findings", findings }
		: { ok: true, applied: true };
}

export function renderRepoCommitPrivateScanRefusal(
	verdict: Extract<RepoCommitPrivateScanVerdict, { ok: false }>,
): string {
	if (verdict.error === "private_scan_org_not_authorized")
		return "The canonical Tedix repository accepts tedi commits only from the organization its private scan rules are scoped to.";
	if (verdict.error === "private_scan_rules_unavailable")
		return "Required private scan rules are absent or empty on tedi-runtime, so a commit to the canonical Tedix repository fails closed.";
	return [
		"Private customer-identity scan found:",
		...(verdict.findings ?? []).map((finding) => `- ${finding}`),
		"Matched values are intentionally redacted. Remove the value; never relax the rule.",
	].join("\n");
}
