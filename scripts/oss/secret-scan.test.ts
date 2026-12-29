import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { brotliCompressSync } from "node:zlib";
import {
	renderSecretScan,
	scanCommits,
	scanTrackedFiles,
	trailerFindings,
} from "./secret-scan";
import {
	requirePrivateScanRules,
	SECRET_SCAN_ALLOWLIST_PATH,
} from "./secret-scan-rules";
import { detachedGitEnv } from "./git-env";

const fixtures: string[] = [];

function fixture(files: Record<string, string>): string {
	const root = mkdtempSync(resolve(tmpdir(), "tedix-secret-scan-"));
	fixtures.push(root);
	const initialized = spawnSync(
		"git",
		["init", "--quiet", "--initial-branch=main"],
		{ cwd: root, env: detachedGitEnv() },
	);
	if (initialized.status !== 0) throw new Error(initialized.stderr.toString());
	for (const [path, content] of Object.entries(files)) {
		const destination = resolve(root, path);
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, content);
	}
	const added = spawnSync("git", ["add", "--all"], {
		cwd: root,
		env: detachedGitEnv(),
	});
	if (added.status !== 0) throw new Error(added.stderr.toString());
	return root;
}

function commitFixture(
	root: string,
	identity: string,
	message: string,
): string {
	const [name = "", email = ""] = identity.split("|");
	const result = spawnSync(
		"git",
		[
			"-c",
			`user.name=${name}`,
			"-c",
			`user.email=${email}`,
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			message,
		],
		{ cwd: root, env: detachedGitEnv() },
	);
	if (result.status !== 0) throw new Error(result.stderr.toString());
	return spawnSync("git", ["rev-parse", "HEAD"], {
		cwd: root,
		env: detachedGitEnv(),
	})
		.stdout.toString()
		.trim();
}

function setOriginMain(root: string, commit: string): void {
	const result = spawnSync(
		"git",
		["update-ref", "refs/remotes/origin/main", commit],
		{ cwd: root, env: detachedGitEnv() },
	);
	if (result.status !== 0) throw new Error(result.stderr.toString());
}

afterEach(() => {
	for (const root of fixtures.splice(0)) rmSync(root, { recursive: true });
});

/**
 * Placeholder overlay in the shape of `private-scan-rules.json`. The real
 * file names customers and live ids, so it never ships and never appears in
 * this (published) test; these invented values exercise the same mechanics.
 */
const PLACEHOLDER_ACCOUNT = "0123456789abcdef0123456789abcdef";
function placeholderRules(chanceMatch?: string): string {
	const dir = mkdtempSync(resolve(tmpdir(), "tedix-secret-rules-"));
	fixtures.push(dir);
	const path = resolve(dir, "private-scan-rules.json");
	writeFileSync(
		path,
		JSON.stringify({
			rules: [
				{
					rule: "customer-identity",
					pattern: "(?<![a-z0-9])globexcorp",
					flags: "i",
					examples: ["globexcorp"],
				},
				{
					rule: "cloudflare-account-id",
					pattern: PLACEHOLDER_ACCOUNT,
					flags: "i",
					exemptExportRewritten: true,
					examples: [PLACEHOLDER_ACCOUNT],
				},
				...(chanceMatch
					? [
							{
								rule: "chance-match",
								pattern: chanceMatch,
								examples: [chanceMatch],
							},
						]
					: []),
			],
		}),
	);
	return path;
}

describe("public secret scan", () => {
	test("scans editor bundle source and metadata, ignoring matches only in compressed text", () => {
		const source = "export {};\n// globexcorp\n";
		const sourceBrotliBase64 = brotliCompressSync(source).toString("base64");
		const chanceMatch = sourceBrotliBase64.match(/[A-Za-z0-9]{8}/)?.[0];
		if (!chanceMatch) throw new Error("fixture needs an encoded-only match");
		expect(source).not.toContain(chanceMatch);
		expect(sourceBrotliBase64).not.toContain("globexcorp");
		const sha256 = createHash("sha256").update(source).digest("hex");
		const bundlePath = "assets/editor.json";
		const findings = scanTrackedFiles(
			fixture({
				[bundlePath]: JSON.stringify(
					{ sha256, sourceBrotliBase64, note: "globexcorp" },
					null,
					"\t",
				),
				"assets/plain.json": JSON.stringify({ sourceBrotliBase64 }),
			}),
			{ privateRulesPath: placeholderRules(chanceMatch) },
		);
		expect(findings).toEqual([
			{ kind: "content", path: bundlePath, rule: "customer-identity", line: 4 },
			{
				kind: "content",
				path: bundlePath,
				rule: "customer-identity",
				line: 3,
				decodedLine: 2,
			},
			{
				kind: "content",
				path: "assets/plain.json",
				rule: "chance-match",
				line: 1,
			},
		]);
	});

	test("keeps a decoded notice allowance across rebuilds and flags added or changed email lines", () => {
		const path = "assets/editor.json";
		const notice = `// MIT copyright ${["maintainer", "upstream-vendor.dev"].join("@")}`;
		const bundle = (source: string) =>
			JSON.stringify({
				sha256: createHash("sha256").update(source).digest("hex"),
				sourceBrotliBase64: brotliCompressSync(source).toString("base64"),
			});
		const root = fixture({
			[SECRET_SCAN_ALLOWLIST_PATH]: JSON.stringify({
				privateKeyHeaders: [],
				secretScan: [
					{
						path,
						rule: "customer-email",
						reason: "Reviewed upstream notice",
						sha256: createHash("sha256")
							.update(JSON.stringify({ decodedLines: [notice] }))
							.digest("hex"),
					},
				],
			}),
			[path]: bundle(`${notice}\nexport {};`),
		});
		const rebuilt = `export const version = 2;\n${notice}\n`;
		writeFileSync(resolve(root, path), bundle(rebuilt));
		expect(scanTrackedFiles(root)).toEqual([]);

		const extraEmail = ["contact", "unreviewed-vendor.dev"].join("@");
		writeFileSync(resolve(root, path), bundle(`${rebuilt}// ${extraEmail}\n`));
		const rendered = renderSecretScan(scanTrackedFiles(root));
		expect(rendered).toContain(`${path}:1 (decoded source:3) [customer-email]`);
		expect(rendered).not.toContain(extraEmail);

		writeFileSync(
			resolve(root, path),
			bundle(rebuilt.replace(notice, `${notice} changed`)),
		);
		expect(renderSecretScan(scanTrackedFiles(root))).toContain(
			`${path}:1 (decoded source:2) [customer-email]`,
		);
	});

	test("rejects an unreadable editor bundle without disclosing its payload", () => {
		const path = "assets/editor.json";
		const payload = "not valid base64";
		const findings = scanTrackedFiles(
			fixture({
				[path]: JSON.stringify({
					sha256: "0".repeat(64),
					sourceBrotliBase64: payload,
				}),
			}),
		);
		expect(findings).toEqual([
			{ kind: "content", path, rule: "invalid-editor-bundle", line: 1 },
		]);
		expect(renderSecretScan(findings)).not.toContain(payload);
	});

	test("NUL-containing source cannot bypass private content rules", () => {
		const root = fixture({
			"src/example.ts": "export const tenant = 'globex\0corp';\n",
			"assets/example.png": "\0synthetic image bytes globexcorp",
		});
		const findings = scanTrackedFiles(root, {
			privateRulesPath: placeholderRules(),
		});
		expect(findings.map(({ path, rule }) => ({ path, rule }))).toEqual([
			{ path: "src/example.ts", rule: "nul-in-text-source" },
			{ path: "src/example.ts", rule: "customer-identity" },
		]);
	});

	test("reports sensitive paths and redacted credential rules", () => {
		const fakeToken = ["ghp", "_123456789012345678901234"].join("");
		const findings = scanTrackedFiles(
			fixture({
				"config/.env.production": "TOKEN=not-printed\n",
				"src/config.ts": `const token = "${fakeToken}";\n`,
			}),
		);
		expect(findings).toEqual([
			{
				kind: "path",
				path: "config/.env.production",
				rule: "sensitive-path",
			},
			{
				kind: "content",
				line: 1,
				path: "src/config.ts",
				rule: "github-token",
			},
		]);
		const rendered = renderSecretScan(findings);
		expect(rendered).toContain("src/config.ts:1 [github-token]");
		expect(rendered).not.toContain(fakeToken);
	});

	test("accepts only hash-bound reviewed fixture matches", () => {
		const fakeToken = ["ghp", "_123456789012345678901234"].join("");
		const fixtureContent = `const token = "${fakeToken}";\n`;
		const fixtureHash = createHash("sha256")
			.update(fixtureContent)
			.digest("hex");
		const path = "src/config.ts";
		const root = fixture({
			[SECRET_SCAN_ALLOWLIST_PATH]: `${JSON.stringify({
				privateKeyHeaders: [],
				secretScan: [
					{
						path,
						reason: "Synthetic credential-redaction fixture",
						rule: "github-token",
						sha256: fixtureHash,
					},
				],
			})}\n`,
			[path]: fixtureContent,
		});
		expect(scanTrackedFiles(root)).toEqual([]);

		writeFileSync(resolve(root, path), `${fixtureContent}\n`);
		expect(scanTrackedFiles(root)).toEqual([
			{ kind: "content", path, rule: "github-token", line: 1 },
			{ kind: "allowlist", path, rule: "stale-allowlist:github-token" },
		]);
	});

	test("fails closed when a required private overlay is absent or empty", () => {
		const dir = mkdtempSync(resolve(tmpdir(), "tedix-secret-rules-required-"));
		fixtures.push(dir);
		expect(() => requirePrivateScanRules(resolve(dir, "missing.json"))).toThrow(
			"required private scan rules are absent or empty",
		);
		const empty = resolve(dir, "empty.json");
		writeFileSync(empty, JSON.stringify({ rules: [] }));
		expect(() => requirePrivateScanRules(empty)).toThrow(
			"required private scan rules are absent or empty",
		);
	});

	test("scans pushed commit messages and identities with the same rules", () => {
		const privateRulesPath = placeholderRules();
		const root = fixture({ "src/index.ts": "export {};\n" });
		const base = commitFixture(root, "Ada Codex|ada@acme.dev", "chore: base");
		setOriginMain(root, base);
		// A contributor's real address is exempt; split so this file is not a finding.
		const clean = commitFixture(
			root,
			`Outside Contributor|${["someone", "a-real-partner.de"].join("@")}`,
			"fix: a public change\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
		);
		const leaky = commitFixture(
			root,
			"Ada Codex|ada@globexcorp.example",
			`fix(billing): repair the globexcorp tenant\n\naccount ${PLACEHOLDER_ACCOUNT}`,
		);
		expect(
			scanCommits(root, [{ base, head: clean }], { privateRulesPath }),
		).toEqual([]);
		const findings = scanCommits(root, [{ base, head: leaky }], {
			privateRulesPath,
		}).map((finding) => `${finding.path}:${finding.line}:${finding.rule}`);
		const at = `commit ${leaky.slice(0, 12)}`;
		expect(findings.sort()).toEqual([
			`${at}:1:customer-identity`,
			`${at}:2:customer-identity`,
			`${at}:3:customer-identity`,
			`${at}:5:cloudflare-account-id`,
		]);
	});

	test("rejects malformed, split, partial or duplicated trailers", () => {
		const item = "33708ba5-b62d-4cd8-8d44-e0353e47b412";
		const id = "01a105c7-a9ae-7440-9449-a37e588b09a6";
		// Session without a harness prefix.
		expect(
			trailerFindings(`fix: a\n\nWork-Item: ${item}\nAgent-Session: ${id}`),
		).toEqual([4]);
		// Descriptive suffix after the session uuid.
		expect(
			trailerFindings(
				`fix: a\n\nWork-Item: ${item}\nAgent-Session: codex:${id}-review-20261005`,
			),
		).toEqual([4]);
		// A blank line splits the block, so Git sees only the last paragraph.
		expect(
			trailerFindings(
				`fix: a\n\nWork-Item: ${item}\n\nAgent-Session: codex:${id}`,
			),
		).toEqual([3]);
		// One trailer without the other.
		expect(trailerFindings(`fix: a\n\nWork-Item: ${item}`)).toEqual([3]);
		// Not a uuid, and a repeated session.
		expect(
			trailerFindings(
				`fix: a\n\nWork-Item: TEDIX-12\nAgent-Session: codex:${id}\nAgent-Session: codex:${id}`,
			),
		).toEqual([3, 5]);
	});

	test("accepts only the exact OpenCode owner-host session shape", () => {
		const message = `fix: a

Work-Item: 11111111-1111-4111-8111-111111111111
Agent-Session: opencode:ses_0123456789abCDEFghijKLMNop:owner-host:0123456789ab`;
		expect(trailerFindings(message)).toEqual([]);
		for (const invalid of [
			message.replace(":owner-host:0123456789ab", ":owner-host"),
			message.replace("opencode:", "claude-code:"),
			message + "-review",
		])
			expect(trailerFindings(invalid)).toEqual([4]);
	});

	test("requires both native UUIDs and the exact encoding for a delegated T3 session", () => {
		const command = "22222222-2222-4222-8222-222222222222";
		const task = "33333333-3333-4333-8333-333333333333";
		const message = `fix: a

Work-Item: 11111111-1111-4111-8111-111111111111
Agent-Session: t3:thread:delegated-task:command%3Amcp%3A${command}%3Adelegate-task%3A${task}`;
		expect(trailerFindings(message)).toEqual([]);
		for (const invalid of [
			message.replace(command, "unknown"),
			message.replace(task, "unknown"),
			message.replace(/Agent-Session: [^:]+:/, "Agent-Session: codex:"),
			decodeURIComponent(message),
			message + "-review",
		])
			expect(trailerFindings(invalid)).toEqual([4]);
	});

	test("fails closed when origin/main is missing for an existing ref", () => {
		const root = fixture({ "src/index.ts": "export {};\n" });
		const base = commitFixture(root, "Ada Codex|ada@acme.dev", "chore: base");
		const head = commitFixture(root, "Ada Codex|ada@acme.dev", "chore: next");
		expect(() => scanCommits(root, [{ base, head }])).toThrow();
	});

	test("fails closed when tracked-file discovery fails", () => {
		const root = mkdtempSync(resolve(tmpdir(), "tedix-secret-scan-no-git-"));
		fixtures.push(root);
		expect(() => scanTrackedFiles(root)).toThrow("not a git repository");
	});
});
