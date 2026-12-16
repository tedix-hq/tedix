import type { SelectedConversationModelIdentity } from "./turn-model-attribution";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { SystemModelMessage } from "ai";

const PROMPT_CACHE_NAMESPACE_VERSION = 1;
export const MAINTENANCE_PROMPT_CACHE_SURFACE = "mcp:maintenance";

export interface PromptCacheIdentity {
	orgId: string;
	tediId: string;
	surface: string;
	stableSystemPrefix: string;
}

/**
 * Derive an opaque cache namespace. Tenant and tedi identity are deliberately
 * part of the digest: a provider cache hit may cross sessions for one worker,
 * but can never become a cross-tenant or cross-tedi prompt side channel.
 */
export async function promptCacheKey(
	identity: PromptCacheIdentity,
): Promise<string> {
	const digest = await sha256Hex(
		JSON.stringify([
			PROMPT_CACHE_NAMESPACE_VERSION,
			identity.orgId,
			identity.tediId,
			identity.surface,
			identity.stableSystemPrefix,
		]),
	);
	// Azure caps prompt_cache_key at 64 characters. The namespace version is
	// already hashed, so keep all 256 bits without a printable prefix.
	return digest;
}

/**
 * Join a turn's system prompt with every turn-invariant block ahead of every
 * per-turn block. Prefix caches (Workers AI, Azure) reuse only the bytes before
 * the first difference, so per-turn context such as memory recall, matched
 * directives and retrieved skills must follow the persona and the runtime
 * contract, never sit between them.
 */
export function cacheOrderedSystemPrompt(
	stable: readonly string[],
	perTurn: readonly string[],
): string {
	return [...stable, ...perTurn].filter(Boolean).join("\n\n");
}

export interface ExplicitPromptCacheConfig {
	instructions: SystemModelMessage[];
	providerOptions: {
		azure: {
			promptCacheKey: string;
			promptCacheOptions: { mode: "explicit" | "implicit"; ttl: "30m" };
		};
	};
}

export function supportsExplicitPromptCache(
	input: SelectedConversationModelIdentity,
): boolean {
	return (
		input.provider === "azure-openai" &&
		/^gpt-(?:5\.6|[6-9])(?:[-.]|$)/.test(input.model)
	);
}

/**
 * Split only a proven parent-stamped prefix. The dynamic suffix — MCP tools,
 * consent, runtime capabilities, and turn-specific guidance — remains uncached.
 */
export function explicitPromptCacheConfig(
	input: SelectedConversationModelIdentity & {
		system: string;
		stableSystemPrefix: string | null;
		cacheKey: string | null;
		surface?: string | null;
	},
): ExplicitPromptCacheConfig | null {
	if (
		!supportsExplicitPromptCache(input) ||
		!input.stableSystemPrefix ||
		!input.cacheKey ||
		!input.system.startsWith(input.stableSystemPrefix)
	)
		return null;

	const suffix = input.system.slice(input.stableSystemPrefix.length);
	return {
		instructions: [
			{
				role: "system",
				content: input.stableSystemPrefix,
				providerOptions: {
					azure: {
						promptCacheBreakpoint: { mode: "explicit" },
					},
				},
			},
			...(suffix ? [{ role: "system" as const, content: suffix }] : []),
		],
		providerOptions: {
			azure: {
				promptCacheKey: input.cacheKey,
				promptCacheOptions: {
					// The stable breakpoint can be shared across scheduled runs.
					// Let Azure also cache the growing transcript within each run.
					mode:
						input.surface === MAINTENANCE_PROMPT_CACHE_SURFACE
							? "implicit"
							: "explicit",
					ttl: "30m",
				},
			},
		},
	};
}
