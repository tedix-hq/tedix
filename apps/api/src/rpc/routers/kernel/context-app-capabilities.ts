import type { DbClient } from "@tedix/db/client";
import { listCapabilitiesByIdsForOrganization } from "@tedix/db/queries/capabilities";
import { listConversationCapabilities } from "@tedix/db/queries/conversation-capabilities";
import type { App } from "@tedix/db/schema/apps";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { KernelContext } from "./context-types";

const RENDER_CAPABILITIES_CAP = 6;

type ContextReadSource =
	| "tedis"
	| "apps"
	| "tediCapabilities"
	| "referencedSkill"
	| "referencedWorkItems"
	| "workItems"
	| "facts"
	| "messageFacts"
	| "rationale"
	| "workflows"
	| "speaker"
	| "history"
	| "chatScreen"
	| "selectionPriors"
	| "conversationCapabilities"
	| "conversationArtifactPins"
	| "recentConversations"
	| "openWorkRequests"
	| "personalCalendar";

/**
 * Run a read defensively: any failure degrades to the provided fallback
 * (an empty slice) rather than throwing, keeping the kernel fail-soft.
 */
export async function safeRead<T>(
	read: () => Promise<T>,
	fallback: T,
	source: ContextReadSource,
): Promise<T> {
	try {
		return await read();
	} catch (error) {
		console.warn({
			component: "kernel.context",
			event: "read_failed",
			source,
			exception: safeExceptionTopology(error),
		});
		return fallback;
	}
}

/**
 * Derive a compact list of enabled capability flags from an app's structured
 * `AppMetadata.capabilities` object. We surface the primary vertical plus any
 * boolean feature whose `.enabled` flag is set (checkout, cart, wishlist, …)
 * and any top-level boolean flag — enough for the planner to reason about what
 * an app can do without dumping the whole config.
 */
export function deriveAppCapabilities(app: App): string[] | undefined {
	const caps = app.metadata?.capabilities;
	const out: string[] = [];
	if (caps && typeof caps === "object") {
		if (typeof caps.vertical === "string" && caps.vertical.length > 0) {
			out.push(caps.vertical);
		}

		for (const [key, value] of Object.entries(caps)) {
			if (key === "vertical") continue;
			if (value === true) {
				out.push(key);
				continue;
			}
			if (
				value &&
				typeof value === "object" &&
				(value as { enabled?: unknown }).enabled === true
			) {
				out.push(key);
			}
		}
	}

	// Unified gateways expose tenant control-plane tools through Code Mode rather
	// than app_tools rows. Surface narrow routing capabilities; injecting
	// the full aggregate catalog would couple Home prompt size to tool inventory.
	const mcpConfig =
		app.metadata?.mcpConfig && typeof app.metadata.mcpConfig === "object"
			? (app.metadata.mcpConfig as Record<string, unknown>)
			: null;
	const toolScopes =
		mcpConfig?.toolScopes && typeof mcpConfig.toolScopes === "object"
			? (mcpConfig.toolScopes as Record<string, unknown>)
			: null;
	const catalogScopes = Array.isArray(toolScopes?.catalog)
		? toolScopes.catalog
		: [];
	if (
		mcpConfig?.codeMode === true &&
		catalogScopes.includes("mcp:catalog.write")
	) {
		out.push("catalog.install");
	}

	const workScopes = Array.isArray(toolScopes?.work) ? toolScopes.work : [];
	if (mcpConfig?.codeMode === true && workScopes.includes("mcp:work.write")) {
		out.push("work_items.create");
	}

	if (out.length === 0) return undefined;
	return [...new Set(out)].slice(0, RENDER_CAPABILITIES_CAP);
}

export function kernelContextApps(
	appRows: readonly App[],
): KernelContext["apps"] {
	return appRows.map((app) => {
		const capabilities = deriveAppCapabilities(app);
		const mcpConfig = app.metadata?.mcpConfig as
			| { codeMode?: unknown }
			| null
			| undefined;
		return {
			slug: app.slug,
			name: app.name,
			...(capabilities ? { capabilities } : {}),
			...(mcpConfig?.codeMode === true ? { codeMode: true as const } : {}),
		};
	});
}

/**
 * Derive the bounded approval-authority flag from the operator's org member
 * role. Owners and admins carry authority; members, viewers, and an absent
 * member do not. This is the real authority the delegation dispatch gate
 * consumes — not the coarse role-label heuristic it replaced — but it is still
 * only the bounded approval flag, not the full Speaker Authority envelope.
 */
const APPROVAL_AUTHORITY_ROLES = new Set<string>(["owner", "admin"]);

export function deriveApprovalAuthority(
	role: string | null | undefined,
): boolean {
	return role ? APPROVAL_AUTHORITY_ROLES.has(role) : false;
}

const CONVERSATION_CAPABILITIES_LIMIT = 20;

export async function fetchActiveConversationCapabilities(
	db: DbClient,
	organizationId: string,
	conversationId: string,
): Promise<KernelContext["conversationCapabilities"]> {
	const references = (
		await listConversationCapabilities(db, { organizationId, conversationId })
	).slice(0, CONVERSATION_CAPABILITIES_LIMIT);
	const capabilities = await listCapabilitiesByIdsForOrganization(
		db,
		organizationId,
		references.map((reference) => reference.capabilityId),
	);
	const capabilitiesById = new Map(
		capabilities.map((capability) => [capability.id, capability]),
	);
	const active: KernelContext["conversationCapabilities"] = [];
	for (const reference of references) {
		const capability = capabilitiesById.get(reference.capabilityId);
		if (!capability || capability.status !== "active") continue;
		active.push({
			id: reference.id,
			capabilityId: reference.capabilityId,
			replayName: reference.replayName,
			name: capability.name,
			slug: capability.slug,
			whyPresent: {
				type: reference.attachedByType,
				actorId: reference.attachedById,
				attachedAt: reference.createdAt,
			},
		});
	}
	return active;
}
