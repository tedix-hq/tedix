import assert from "node:assert/strict";
import {
	renderRepoCommitPrivateScanRefusal,
	scanRepoCommitPrivateRules,
} from "./repo-commit-private-scan";

const env = {
	TEDIX_PRIVATE_SCAN_ORG_ID: "org_owner",
	TEDIX_PRIVATE_SCAN_RULES_JSON: JSON.stringify({
		rules: [{ rule: "customer-name", pattern: "globex", flags: "gi" }],
	}),
};
const commit = (
	orgId: string | null,
	content = "clean",
	owner = "Tedix-HQ",
	repo = "tedix",
) => ({
	orgId,
	owner,
	repo,
	message: "Change",
	changes: [{ path: "a.txt", content: `line\n${content}` }],
});

// Another organization's tedi cannot commit to canonical Tedix.
assert.deepEqual(scanRepoCommitPrivateRules(env, commit("org_other")), {
	ok: false,
	error: "private_scan_org_not_authorized",
});
assert.deepEqual(
	scanRepoCommitPrivateRules(
		{ ...env, TEDIX_PRIVATE_SCAN_ORG_ID: "" },
		commit(""),
	),
	{ ok: false, error: "private_scan_org_not_authorized" },
);
// Missing or empty rules fail closed, like a human push.
assert.deepEqual(
	scanRepoCommitPrivateRules(
		{ ...env, TEDIX_PRIVATE_SCAN_RULES_JSON: '{"rules":[]}' },
		commit("org_owner"),
	),
	{ ok: false, error: "private_scan_rules_unavailable" },
);
// A match is refused with its location, never the value; g does not skip lines.
const refused = scanRepoCommitPrivateRules(
	env,
	commit("org_owner", "Globex\nglobex"),
);
assert.deepEqual(refused, {
	ok: false,
	error: "private_scan_findings",
	findings: ["a.txt:2 [customer-name]", "a.txt:3 [customer-name]"],
});
// A matching path is the value too: refer to it by position, never by name.
const matchedPath = scanRepoCommitPrivateRules(env, {
	...commit("org_owner", "globex"),
	changes: [
		{ path: "a.txt", content: "clean" },
		{ path: "docs/Globex.md", content: "line\nglobex" },
	],
});
assert.deepEqual(matchedPath, {
	ok: false,
	error: "private_scan_findings",
	findings: [
		"changed file 2 path:1 [customer-name]",
		"changed file 2:2 [customer-name]",
	],
});
assert.ok(
	!renderRepoCommitPrivateScanRefusal(
		matchedPath as Extract<typeof matchedPath, { ok: false }>,
	)
		.toLowerCase()
		.includes("globex"),
);
assert.deepEqual(scanRepoCommitPrivateRules(env, commit("org_owner")), {
	ok: true,
	applied: true,
});
// Other repositories never read the rules.
assert.deepEqual(
	scanRepoCommitPrivateRules(
		{},
		commit("org_other", "globex", "example", "repository"),
	),
	{ ok: true, applied: false },
);
