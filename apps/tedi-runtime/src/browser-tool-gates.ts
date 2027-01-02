import type { BrowserHostnamePolicy } from "@tedix/api-contract/schemas/tedi-browser-policy";
import type { ToolSet } from "ai";
import {
	BrowserBudgetExceededError,
	browserBudgetExhaustedResult,
	type BrowserBudgetUsage,
} from "./browser-budget-store-do";
import {
	type BrowserEgressDecision,
	browserToolEgressDecision,
} from "./browser-egress-policy";
import { isBrowserInteractionTool } from "./browser-interaction-program";
import {
	readReleaseManifest,
	releasePointerUrls,
} from "@tedix/worker-kit/release-manifest-read";

/** Refused before the browser did anything. The message is safe to show. */
export class BrowserActionRefused extends Error {}

export interface BrowserToolGates {
	requiresApproval(toolName: string): boolean;
	hostnamePolicies: readonly (BrowserHostnamePolicy | undefined)[];
	/** Session-level egress verdict for interactive tools; undefined uses per-call policy. */
	executeEgress?: BrowserEgressDecision | null;
	/** Check handoff authority now; apply any transfer only before execution. */
	enforceTakeover(toolName: string): Promise<void | (() => Promise<void>)>;
	onEgressDenied(
		toolName: string,
		decision: Extract<BrowserEgressDecision, { decision: "deny" }>,
	): Promise<void>;
	/** Throws {@link BrowserBudgetExceededError} once the daily budget is spent. */
	consumeBudget(): void;
	/** Records an exhausted budget; the tool then returns a result, not an error. */
	onBudgetExhausted?(
		toolName: string,
		usage: BrowserBudgetUsage,
	): void | Promise<void>;
	/** Retains quick action results. Interactive tools project their own results. */
	retain(result: unknown): Promise<unknown>;
}

/**
 * Wrap the SDK browser tools in the takeover, egress, budget and approval
 * gates, in that order, for either session mode.
 */
export function governBrowserTools(
	sdkTools: ToolSet,
	gates: BrowserToolGates,
): ToolSet {
	const governed: ToolSet = {};
	for (const [name, definition] of Object.entries(sdkTools)) {
		const execute = definition.execute;
		governed[name] = {
			...definition,
			...(name === "browser_markdown" &&
			typeof definition.description === "string"
				? {
						description: `${definition.description} Reads of these release pointers verify the published version and sourceSha without consuming browser allowance, even at zero remaining calls: ${releasePointerUrls.join(", ")}. Report a current version only when status is verified.`,
					}
				: {}),
			...(gates.requiresApproval(name) ? { needsApproval: true } : {}),
			...(execute
				? {
						execute: async (input: unknown, options: unknown) => {
							const transferControl = await gates.enforceTakeover(name);
							const interactive =
								name === "browser_execute" || isBrowserInteractionTool(name);
							// A click or typed Enter can navigate anywhere, so the plain
							// tools take browser_execute's session verdict.
							let egress =
								interactive && gates.executeEgress !== undefined
									? gates.executeEgress
									: browserToolEgressDecision(
											interactive ? "browser_execute" : name,
											input,
											gates.hostnamePolicies,
										);
							// Guardrails would block a disallowed URL; refuse it before
							// a tab opens.
							if (!egress && name === "browser_open")
								egress = browserToolEgressDecision(
									name,
									input,
									gates.hostnamePolicies,
								);
							if (egress?.decision === "deny") {
								await gates.onEgressDenied(name, egress);
								throw new BrowserActionRefused(
									`Browser egress denied (${egress.reason}${egress.hostname ? `: ${egress.hostname}` : ""})`,
								);
							}
							if (name === "browser_markdown") {
								const release = await readReleaseManifest(input);
								if (release) return gates.retain(release);
							}
							try {
								gates.consumeBudget();
							} catch (error) {
								if (!(error instanceof BrowserBudgetExceededError)) throw error;
								await gates.onBudgetExhausted?.(name, error.usage);
								return browserBudgetExhaustedResult(name, error.usage);
							}
							await transferControl?.();
							const result = await execute(input as never, options as never);
							return interactive ? result : gates.retain(result);
						},
					}
				: {}),
		} as ToolSet[string];
	}
	return governed;
}
