/**
 * Fail-closed contract for the operator-consent consumer: the attestation is
 * honored only with the tedi edge's platform-caller marker and the exact
 * gateway envelope, and every deviation parses to null.
 * Run: `bun run src/operator-consent.test.ts`.
 */
import assert from "node:assert/strict";
import {
	parseOperatorConsent,
	renderOperatorConsentBlock,
} from "./operator-consent";

const ENVELOPE = {
	v: 1,
	runId: "run-1234",
	createdBy: "user:U39z24",
	attestedBy: "tedix-mcp-gateway",
} as const;
const EDGE_MARKER = { "X-Tedix-Platform-Caller": "tedi-edge" };

function parse(
	consent: string,
	marker: Record<string, string> = EDGE_MARKER,
): ReturnType<typeof parseOperatorConsent> {
	return parseOperatorConsent(
		new Headers({ ...marker, "X-Tedix-Operator-Consent": consent }),
	);
}

// ── Accepts the gateway envelope behind the edge marker ───────────────────────
// The gateway omits skillId when the run has none.
assert.deepEqual(parse(JSON.stringify(ENVELOPE)), ENVELOPE);
const withSkill = { ...ENVELOPE, skillId: "skill-5678" };
assert.deepEqual(parse(JSON.stringify(withSkill)), withSkill);

// ── Fail-closed: every deviation is null ──────────────────────────────────────
// A consent header without the edge's own marker is worthless.
assert.equal(parse(JSON.stringify(ENVELOPE), {}), null);
assert.equal(
	parse(JSON.stringify(ENVELOPE), { "X-Tedix-Platform-Caller": "mcp-gateway" }),
	null,
);
// Malformed JSON must not throw and fail the turn.
assert.equal(parse("{not json"), null);
for (const patch of [
	// Runs no person started must never attest.
	{ createdBy: "agent:abc" },
	{ createdBy: "tedi:xyz" },
	{ createdBy: "schedule" },
	{ attestedBy: "someone-else" },
	{ v: 2 },
	{ runId: "" },
]) {
	assert.equal(
		parse(JSON.stringify({ ...ENVELOPE, ...patch })),
		null,
		`patch ${JSON.stringify(patch)} must fail closed`,
	);
}

// ── The rendered block scopes consent to one run and one person ───────────────
const block = renderOperatorConsentBlock(ENVELOPE);
assert.ok(block.includes(ENVELOPE.runId));
assert.ok(block.includes(ENVELOPE.createdBy));
