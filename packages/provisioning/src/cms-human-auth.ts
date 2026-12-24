/**
 * Reviewed CMS human-auth bundle check and marker carry on activation.
 */

import {
	cmsQueryDb,
	type CmsDatabase,
} from "@tedix/db/queries/cms-control-plane/client";
import { readCmsHumanAuthMarker } from "@tedix/db/queries/cms-control-plane/human-authority";
import { sha256Hex } from "@tedix/worker-kit/crypto";

/** The locked middleware root that imports the reviewed human auth chunk. */
export const CMS_HUMAN_AUTH_MODULE = "virtual_astro_middleware.mjs";
// Reviewed fingerprints of the compiled verifier and its reachable auth dispatch
// in the current shared-module bundle. These slices permit unrelated theme changes
// while failing closed if compilation changes the authentication path.
const HUMAN_AUTH_VERIFIER_SHA256 =
	"b1206e2205006a7b8f5ed4071bba53a53b8245c131476ab28012911836d62b3c";
const HUMAN_AUTH_DISPATCH_SHA256 =
	"79e3cb40520aea3074cee32dd800ec7101c90aaab22750c43fd548c5a94e8de0";
export const CMS_HUMAN_AUTH_MODULE_MAX_BYTES = 1024 * 1024;
// Shared chunks include theme dependencies; the reviewed marketing artifact is 1.58 MB.
export const CMS_HUMAN_AUTH_CHUNK_MAX_BYTES = 2 * 1024 * 1024;

function containsAuthority(text: string): boolean {
	if (
		/async function authenticate(?:HumanAssertion)?\(|var authenticate = authenticate\$1;|await authenticate\(request, authMode\.config\)/.test(
			text,
		)
	)
		return true;

	return text.split("\n").some((line) => {
		const importStart = line.indexOf("import {");
		const exportStart = line.indexOf("export {");
		return (
			(importStart >= 0 &&
				line.includes("authenticate$1", importStart + "import {".length)) ||
			(exportStart >= 0 &&
				line.includes("authenticate as ", exportStart + "export {".length))
		);
	});
}

// Scan the emitted bundle for comments and quoted examples, not declarations.
function hasHiddenAuthority(text: string): boolean {
	const openers = /\/\*|\/\/|["'`]/g;
	const lastBlockClose = text.lastIndexOf("*/");
	const unclosedQuotes = new Map<string, number>();
	for (let opener = openers.exec(text); opener; opener = openers.exec(text)) {
		const delimiter = opener[0];
		let end = openers.lastIndex;
		if (delimiter === "/*") {
			if (end > lastBlockClose) continue;
			end = text.indexOf("*/", end) + 2;
		} else if (delimiter === "//") {
			const newline = text.indexOf("\n", end);
			end = newline === -1 ? text.length : newline;
		} else {
			if (opener.index < (unclosedQuotes.get(delimiter) ?? 0)) continue;
			while (end < text.length && text[end] !== delimiter) {
				if (text[end] === "\\") {
					if (/[\r\n\u2028\u2029]/.test(text[end + 1] ?? "")) break;
					end++;
				}
				end++;
			}
			if (text[end] !== delimiter) {
				// A later opener of the same kind in this span cannot close either.
				// Remember where the scan stopped rather than rereading the span.
				unclosedQuotes.set(delimiter, end);
				continue;
			}
			end++;
		}
		if (containsAuthority(text.slice(opener.index, end))) return true;
		openers.lastIndex = end;
	}
	return false;
}

/**
 * True when a compiled middleware graph resolves exactly the reviewed human
 * assertion verifier and auth dispatch. This is the one compatibility check
 * behind both the manual `set_human_auth_activation` opt-in and the automatic
 * marker carry-forward on bundle activation.
 */
export async function hasReviewedCmsHumanAuth(
	source: string,
	graph?: {
		modules: readonly string[];
		readModule: (module: string) => Promise<string | null>;
	},
): Promise<boolean> {
	if (
		new TextEncoder().encode(source).byteLength >
		CMS_HUMAN_AUTH_MODULE_MAX_BYTES
	)
		return false;
	if (graph && new Set(graph.modules).size !== graph.modules.length)
		return false;
	if (!graph) return false;
	if (hasHiddenAuthority(source)) return false;
	const binding = "var authenticate = authenticate$1;";
	const invocation = "await authenticate(request, authMode.config)";
	if (
		source.split(binding).length !== 2 ||
		source.split(invocation).length !== 2 ||
		source.indexOf(invocation) <= source.indexOf(binding)
	)
		return false;
	// Exact emitted named-import syntax: one immutable reviewed auth export, one hop.
	const imports = [
		...source.matchAll(/^import \{ ([^{}\n]+) \} from "([^"\n]+)";$/gm),
	].filter((match) =>
		match[1]!.split(", ").some((spec) => spec.endsWith(" as authenticate$1")),
	);
	if (imports.length !== 1) return false;
	const imported = imports[0]!;
	if (source.indexOf(imported[0]) >= source.indexOf(binding)) return false;
	const specs = imported[1]!
		.split(", ")
		.filter((spec) => spec.endsWith(" as authenticate$1"));
	if (
		specs.length !== 1 ||
		!/^[A-Za-z_$][\w$]* as authenticate\$1$/.test(specs[0]!)
	)
		return false;
	// Reject additional local declarations and shadowing; accept only this emitted alias.
	if (
		source.match(/\bauthenticate\$1\b/g)?.length !== 2 ||
		source.match(/\bauthenticate\s*=/g)?.length !== 1 ||
		/(?:function|(?:const|let|var)) authenticate\$1\b/.test(source)
	)
		return false;
	const path = imported[2]!;
	if (!/^\.\/chunks\/[A-Za-z0-9_-]+\.mjs$/.test(path)) return false;
	const module = path.slice(2);
	if (graph.modules.filter((value) => value === module).length !== 1)
		return false;
	const chunk = await graph.readModule(module);
	if (
		chunk === null ||
		new TextEncoder().encode(chunk).byteLength > CMS_HUMAN_AUTH_CHUNK_MAX_BYTES
	)
		return false;
	if (hasHiddenAuthority(chunk)) return false;
	const exportedName = specs[0]!.split(" as ")[0]!;
	const exports = [...chunk.matchAll(/^export \{ ([^{}\n]+) \};$/gm)];
	if (
		exports.length !== 1 ||
		exports[0]![1]!
			.split(", ")
			.filter((spec) => spec.endsWith(` as ${exportedName}`)).length !== 1 ||
		!exports[0]![1]!.split(", ").includes(`authenticate as ${exportedName}`)
	)
		return false;
	if (
		chunk.match(/\basync function authenticate\(/g)?.length !== 1 ||
		/\bauthenticate\s*=/.test(chunk) ||
		chunk.match(/\bfunction authenticateHumanAssertion\(/g)?.length !== 1
	)
		return false;
	const start = chunk.indexOf("async function authenticateHumanAssertion(");
	const end = chunk.indexOf("\nfunction readStringArray(", start);
	const dispatch = chunk.indexOf("async function authenticate(", end);
	const dispatchEnd = chunk.indexOf(
		"const projectId = resolveProjectId(",
		dispatch,
	);
	if (start < 0 || end <= start || dispatch <= end || dispatchEnd <= dispatch)
		return false;
	const [verifierHash, dispatchHash] = await Promise.all([
		sha256Hex(chunk.slice(start, end)),
		sha256Hex(chunk.slice(dispatch, dispatchEnd)),
	]);
	return (
		verifierHash === HUMAN_AUTH_VERIFIER_SHA256 &&
		dispatchHash === HUMAN_AUTH_DISPATCH_SHA256
	);
}

/**
 * What bundle activation did to the site's human OAuth marker
 * (`config.blog.humanAssertionBundleEtag`):
 * - `carried`: the marker matched the outgoing bundle and the incoming bundle
 *   carries the reviewed verifier, so it now names the new active etag.
 * - `needs_review`: the marker matched the outgoing bundle but the incoming
 *   bundle's verifier or dispatch differs from the reviewed fingerprints (or
 *   the carry lost its CAS); human access stays off until a platform admin
 *   reviews and runs `set_human_auth_activation`.
 * - `unchanged`: no marker, or the marker was already stale before this
 *   activation; nothing was touched.
 */
export type CmsHumanAuthorityCarry = "carried" | "needs_review" | "unchanged";

export interface CmsHumanAuthorityCarryPlan {
	carry: { previousEtag: string; targetEtag: string } | null;
	outcome: CmsHumanAuthorityCarry;
}

/** The reviewed capability is checked before the query owner atomically activates and carries its marker. */
export async function planCmsHumanAuthorityCarry(
	db: CmsDatabase,
	input: {
		slug: string;
		previousActiveEtag: string | null;
		targetEtag: string;
		modules: string[];
		readModule: (module: string) => Promise<string | null>;
	},
): Promise<CmsHumanAuthorityCarryPlan> {
	if (input.previousActiveEtag === null)
		return { carry: null, outcome: "unchanged" };
	const marker = await readCmsHumanAuthMarker(cmsQueryDb(db), input.slug);
	if (typeof marker !== "string" || marker !== input.previousActiveEtag)
		return { carry: null, outcome: "unchanged" };
	try {
		if (
			input.modules.filter((module) => module === CMS_HUMAN_AUTH_MODULE)
				.length !== 1
		)
			return { carry: null, outcome: "needs_review" };
		const source = await input.readModule(CMS_HUMAN_AUTH_MODULE);
		if (
			source === null ||
			source.length > CMS_HUMAN_AUTH_MODULE_MAX_BYTES ||
			!(await hasReviewedCmsHumanAuth(source, input))
		)
			return { carry: null, outcome: "needs_review" };
	} catch {
		return { carry: null, outcome: "needs_review" };
	}
	return {
		outcome: "carried",
		carry: {
			previousEtag: input.previousActiveEtag,
			targetEtag: input.targetEtag,
		},
	};
}

export function resolveCmsHumanAuthorityCarry(
	plan: CmsHumanAuthorityCarryPlan,
	carried: boolean,
): CmsHumanAuthorityCarry {
	return plan.carry ? (carried ? "carried" : "needs_review") : plan.outcome;
}
