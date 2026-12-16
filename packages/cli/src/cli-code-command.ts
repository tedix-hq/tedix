import {
	recordSessionScope,
	scopeFromWorkResult,
	scopeSession,
} from "./session-scope";
import { readFileSync } from "node:fs";
import {
	codeOutputValue,
	innerFailureMessage,
	formatCodeValue,
	resolveCodeResult,
} from "./code-result";
import type { TedixHomeClient } from "./home-client";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import { type CliOptions } from "./shared";

/**
 * Resolve the JS source for `tedix code`: the positional argument, else piped
 * stdin (so `tedix code < script.js` works). Empty when neither is present.
 */
function readCodeSource(options: CliOptions): string {
	const inline = options.prompt?.trim();
	if (inline) return inline;
	if (!process.stdin.isTTY) {
		try {
			return readFileSync(0, "utf8").trim();
		} catch {
			return "";
		}
	}
	return "";
}

async function runDirectCode(
	client: Pick<TedixHomeClient, "runCode" | "runCodeWithDestructiveApproval">,
	source: string,
	destructiveApprovalReason?: string,
	target?: {
		workspace?: string;
		organization?: string;
		url?: string;
		everyOrganization?: boolean;
	},
): Promise<unknown> {
	try {
		return destructiveApprovalReason
			? await client.runCodeWithDestructiveApproval(
					source,
					destructiveApprovalReason,
				)
			: await client.runCode(source);
	} catch (error) {
		const [{ codeDiscoveryErrorMessage }, { errorText }] = await Promise.all([
			import("./code-result"),
			import("./format-trace-inspect"),
		]);
		throw new Error(codeDiscoveryErrorMessage(errorText(error), target), {
			cause: error,
		});
	}
}

export async function runCodeCommand(
	client: TedixHomeClient,
	options: CliOptions,
	workspaceName: string,
	canRecordScope: boolean,
) {
	// Direct Code Mode call against the selected workspace's gateway — the
	// gateway's single `code` tool reaches the org's full app surface in its
	// sandbox. Bypasses the kernel (no Home turn / rationale / audit), so it
	// is an explicit power-user escape hatch, gated only by gateway scopes.
	const source = readCodeSource(options);
	if (!source) {
		throw new Error(
			'Usage: tedix code "<js>"  e.g.  tedix code \'async () => await discover.search({ query: "firecrawl" })\'  (or pipe the snippet via stdin)',
		);
	}
	// A result the gateway kept behind a handle is paged back in full:
	// the token budget bounds the model's view, not the CLI's.
	const normalized = await resolveCodeResult(
		(pageSource) => client.runCode(pageSource),
		await runDirectCode(client, source, options.codeDestructiveApprovalReason, {
			workspace: workspaceName,
			organization: options.organization,
			...(options.urlExplicit ? { url: options.url } : {}),
			everyOrganization:
				!options.organization && isMultiOrganizationMcpUrl(options.url),
		}),
	);
	console.log(
		formatCodeValue(codeOutputValue(normalized, !!options.codeMetadata), {
			json: options.json,
		}),
	);
	if (!normalized.failures && !normalized.truncated && canRecordScope) {
		recordSessionScope({
			workspace: workspaceName,
			organization: options.organization,
			...scopeFromWorkResult(normalized.value, scopeSession(process.env)),
		});
	}
	const { truncationHint, failures } = normalized;
	if (truncationHint) console.error(`\n[tedix] ${truncationHint}`);
	if (failures) {
		console.error(`\n${innerFailureMessage(failures)}`);
		process.exitCode = 1;
	}
}
