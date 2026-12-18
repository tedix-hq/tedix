import type { PluginManifest } from "emdash";

export const MAX_PLUGIN_CODE_BYTES = 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEditorLabel(value: unknown, maxLength = 128): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value.length <= maxLength
	);
}

function hasSupportedFieldWidget(value: unknown): boolean {
	if (!Array.isArray(value) || value.length !== 1) return false;
	const widget: unknown = value[0];
	if (
		!isRecord(widget) ||
		Object.keys(widget).some(
			(key) => !["name", "label", "fieldTypes", "elements"].includes(key),
		) ||
		typeof widget.name !== "string" ||
		!/^[a-z][a-z0-9-]{0,63}$/.test(widget.name) ||
		!isEditorLabel(widget.label) ||
		!Array.isArray(widget.fieldTypes) ||
		widget.fieldTypes.length !== 1 ||
		widget.fieldTypes[0] !== "json" ||
		!Array.isArray(widget.elements) ||
		widget.elements.length < 1 ||
		widget.elements.length > 8
	) {
		return false;
	}
	const actionIds = new Set<string>();
	return widget.elements.every((element: unknown) => {
		if (
			!isRecord(element) ||
			Object.keys(element).some(
				(key) => !["type", "action_id", "label", "placeholder"].includes(key),
			) ||
			element.type !== "text_input" ||
			typeof element.action_id !== "string" ||
			!/^[a-z][a-z0-9_]{0,63}$/.test(element.action_id) ||
			["constructor", "prototype"].includes(element.action_id) ||
			actionIds.has(element.action_id) ||
			!isEditorLabel(element.label) ||
			(element.placeholder !== undefined &&
				!isEditorLabel(element.placeholder, 256))
		) {
			return false;
		}
		actionIds.add(element.action_id);
		return true;
	});
}

function hasSupportedAdminExtensions(manifestInput: unknown): boolean {
	if (
		!manifestInput ||
		typeof manifestInput !== "object" ||
		Array.isArray(manifestInput)
	) {
		return false;
	}
	const admin: unknown = Reflect.get(manifestInput, "admin");
	if (!admin || typeof admin !== "object" || Array.isArray(admin)) {
		return false;
	}
	// Validate raw metadata: Emdash strips unknown widget keys but leaves
	// element keys loose. Neither may silently admit a new host capability.
	return Object.entries(admin).every(([key, value]) =>
		key === "fieldWidgets"
			? hasSupportedFieldWidget(value)
			: (key === "pages" || key === "widgets") &&
				Array.isArray(value) &&
				value.length === 0,
	);
}

export function isContentNotification(name: string): boolean {
	return name === "content:afterSave" || name === "content:afterPublish";
}

export function assertSupportedManifest(
	manifest: PluginManifest,
	code: string,
	manifestInput: unknown,
): void {
	if (
		!manifest ||
		typeof manifest.id !== "string" ||
		typeof manifest.version !== "string" ||
		!manifest.id ||
		!manifest.version ||
		typeof code !== "string" ||
		!code ||
		new TextEncoder().encode(code).byteLength > MAX_PLUGIN_CODE_BYTES
	) {
		throw new Error("Invalid sandbox plugin bundle");
	}
	if (
		!Array.isArray(manifest.capabilities) ||
		manifest.capabilities.some((capability) => capability !== "content:read") ||
		(manifest.capabilities.includes("content:read") &&
			!manifest.hooks.some((hook) =>
				isContentNotification(typeof hook === "string" ? hook : hook.name),
			)) ||
		!Array.isArray(manifest.allowedHosts) ||
		manifest.allowedHosts.length > 0 ||
		Object.keys(manifest.declaredAccess ?? {}).length > 0 ||
		Object.keys(manifest.storage ?? {}).length > 0 ||
		!hasSupportedAdminExtensions(manifestInput) ||
		manifest.mcp !== undefined ||
		!Array.isArray(manifest.hooks) ||
		!manifest.hooks.some(
			(hook) =>
				(typeof hook === "string" ? hook : hook.name) === "plugin:install",
		) ||
		manifest.hooks.some((hook) => {
			const name = typeof hook === "string" ? hook : hook.name;
			if (name === "plugin:install") return false;
			return (
				!isContentNotification(name) ||
				!manifest.capabilities.includes("content:read") ||
				typeof hook === "string" ||
				hook.errorPolicy !== "continue" ||
				hook.exclusive === true
			);
		}) ||
		!Array.isArray(manifest.routes) ||
		manifest.routes.some(
			(route) =>
				typeof route !== "string" &&
				(route.public === true ||
					(route.permission !== undefined &&
						route.permission !== "plugins:manage") ||
					route.response === "raw"),
		)
	) {
		throw new Error("Sandbox plugin declares unsupported host access");
	}
}
