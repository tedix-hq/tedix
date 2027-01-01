import {
	APP_RUNTIME_AGENT_ASK_CAPABILITY,
	APP_RUNTIME_AGENT_ASK_MAX_TEXT_LENGTH,
	AppRuntimeMethodSchema,
	AppRuntimeArgumentsSchema,
	type AppRuntimeRole,
} from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { isLoopbackHostname } from "@tedix/auth/local-demo";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import type {
	AppRuntimeContext,
	AppRuntimeHostDeps,
} from "./app-runtime-host-types";

/** `config.settings` from an app manifest, or none. */
export function appRuntimeSettings(
	manifest: OsGadgetManifest | undefined,
): Record<string, JsonValue> {
	const config = isRecord(manifest?.config) ? manifest.config : {};
	return isRecord(config.settings)
		? (config.settings as Record<string, JsonValue>)
		: {};
}

/** The grants and settings an app context carries, read from its manifest. */
export function appRuntimeContextFromManifest(
	manifest: OsGadgetManifest,
	base: Omit<AppRuntimeContext, "settings" | "grants">,
): AppRuntimeContext {
	return {
		...base,
		settings: appRuntimeSettings(manifest),
		grants: (manifest.resourceGrants ?? []).map((grant) => ({
			slot: grant.slot,
			operations: grant.operations,
		})),
		capabilities: manifest.capabilities ?? [],
	};
}

/**
 * Roles that may ask the workspace agent from an app: signed-in people with
 * at least `use` access. A share-link visitor (`edit`) and a viewer may not.
 */
const AGENT_ASK_ROLES: ReadonlySet<AppRuntimeRole> = new Set([
	"owner",
	"build",
	"use",
]);

export function readRuntimeContext(
	deps: AppRuntimeHostDeps,
): AppRuntimeHostResult {
	const { context } = deps;
	return { ok: true, value: context };
}

export async function readPlatformCosts(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		context.role === "viewer" ||
		!context.capabilities?.includes("billing.platformCosts") ||
		!deps.readPlatformCostMargin
	)
		return { ok: false, error: "not_permitted" };
	const { PlatformCostMarginInputSchema } =
		await import("@tedix/api-contract/schemas/billing-provider-costs");
	const parsed = PlatformCostMarginInputSchema.safeParse(args);
	if (!parsed.success) return { ok: false, error: "bad_arguments" };
	try {
		return {
			ok: true,
			value: await deps.readPlatformCostMargin(parsed.data),
		};
	} catch (error) {
		const denied = isRecord(error) && error.code === "FORBIDDEN";
		return {
			ok: false,
			error: denied ? "not_permitted" : "host_unavailable",
			detail: denied
				? "Platform administrator access is required."
				: "Platform cost report unavailable. Try Reload.",
		};
	}
}

export function openAppLink(
	_deps: AppRuntimeHostDeps,
	args: unknown,
): AppRuntimeHostResult {
	if (!isRecord(args) || typeof args.url !== "string" || args.url.length > 4096)
		return { ok: false, error: "bad_arguments" };
	const { location, navigator } = window;
	// Native record links in saved documents are portable between OS origins.
	const recordLink = /^\/(?:outputs|work\/items)\/[0-9a-f-]{36}$/i.test(
		args.url,
	);
	let url: URL;
	try {
		url = new URL(args.url, recordLink ? location.origin : undefined);
	} catch {
		return { ok: false, error: "bad_arguments" };
	}
	// A page on the web may not send people to services on their own computer.
	const http =
		url.protocol === "http:" &&
		(!isLoopbackHostname(url.hostname) ||
			isLoopbackHostname(location.hostname));
	const mail = url.protocol === "mailto:" && !!url.pathname;
	if (
		(url.protocol !== "https:" && !http && !mail) ||
		url.username ||
		url.password
	)
		return { ok: false, error: "bad_arguments" };
	// The click activates ancestor frames. Check before either navigation,
	// while the browser can still open a tab from that interaction.
	if (!navigator.userActivation?.isActive)
		return {
			ok: false,
			error: "not_permitted",
			detail: "user_activation_required",
		};
	if (
		mail ||
		(args.newTab !== true &&
			url.origin === location.origin &&
			(recordLink || url.pathname.startsWith("/s/")))
	)
		location.assign(url.href);
	else window.open(url.href, "_blank", "noopener,noreferrer");
	return { ok: true, value: null };
}

export async function handleAgentCall(
	deps: AppRuntimeHostDeps,
	args: unknown,
	method: string,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	if (
		!AGENT_ASK_ROLES.has(context.role) ||
		!context.capabilities?.includes(APP_RUNTIME_AGENT_ASK_CAPABILITY)
	)
		return { ok: false, error: "not_permitted" };
	if (method === "agent.status") {
		if (!isRecord(args) || typeof args.turnId !== "string")
			return { ok: false, error: "bad_arguments", detail: "turnId" };
		if (!deps.agentStatus) return { ok: false, error: "host_unavailable" };
		const status = deps.agentStatus(args.turnId);
		if (!status)
			return { ok: false, error: "bad_arguments", detail: "unknown_turn" };
		return { ok: true, value: status };
	}
	if (
		!isRecord(args) ||
		typeof args.text !== "string" ||
		!args.text.trim() ||
		args.text.length > APP_RUNTIME_AGENT_ASK_MAX_TEXT_LENGTH ||
		(args.conversation !== undefined &&
			args.conversation !== "new" &&
			args.conversation !== "current")
	)
		return { ok: false, error: "bad_arguments" };
	if (!deps.askAgent) return { ok: false, error: "host_unavailable" };
	// Only the person's own click sends a message in their name.
	if (!window.navigator.userActivation?.isActive)
		return {
			ok: false,
			error: "not_permitted",
			detail: "user_activation_required",
		};
	const turnId = await deps.askAgent({
		text: args.text.trim(),
		conversation: args.conversation ?? "new",
	});
	if (!turnId) return { ok: false, error: "host_unavailable" };
	return { ok: true, value: { turnId } };
}

export async function callAppServer(
	deps: AppRuntimeHostDeps,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { context } = deps;
	const permission = appRuntimePermission({
		role: context.role,
		operation: "app.call",
		grants: context.grants,
	});
	if (!permission.allowed)
		return { ok: false, error: "not_permitted", detail: permission.reason };
	if (!isRecord(args)) return { ok: false, error: "bad_arguments" };
	const name = AppRuntimeMethodSchema.safeParse(args.method);
	const parameters = AppRuntimeArgumentsSchema.safeParse(args.args ?? []);
	if (!name.success || !parameters.success)
		return { ok: false, error: "bad_arguments" };
	if (!deps.callServer) return { ok: false, error: "host_unavailable" };
	const value = await deps.callServer(name.data, parameters.data);
	const operation = deps.operations?.find((entry) => entry.name === name.data);
	if (operation && operation.effect !== "read") deps.onWrite?.();
	return { ok: true, value };
}
