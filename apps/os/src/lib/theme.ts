/**
 * Tedix OS theme controller.
 * Adapted and modified from Cloudflare OS under Apache-2.0; see
 * `THIRD_PARTY_NOTICES.md`.
 *
 * Three-state preference (system → light → dark) persisted to localStorage.
 * The resolved mode is applied through the shared Kumo appearance contract:
 * `data-theme="tedix"` (static token projection), `data-mode` (Kumo's own
 * styles key on it), and the supported `.dark` compatibility class (drives
 * Tailwind `dark:` variants and the `.dark` token block). `index.html` inlines
 * a pre-paint mirror of `applyResolvedMode` so first paint never flashes.
 */

import { useCallback, useSyncExternalStore } from "react";
import {
	applyOrganizationTheme,
	hydrateCachedOrganizationTheme,
} from "@/lib/organization-theme";

export type OsThemePreference = "system" | "light" | "dark";
export type OsThemeMode = "light" | "dark";

export const OS_THEME_STORAGE_KEY = "tedix-os-theme";
export const OS_GUEST_THEME_STORAGE_KEY = "tedix.os.guest.theme.v1";
export const OS_GADGET_THEME_STORAGE_PREFIX = "tedix.os.gadget.theme.v1:";

const CYCLE: Record<OsThemePreference, OsThemePreference> = {
	system: "light",
	light: "dark",
	dark: "system",
};

function getSystemMode(): OsThemeMode {
	if (typeof window === "undefined") return "light";
	return window.matchMedia("(prefers-color-scheme: dark)").matches
		? "dark"
		: "light";
}

export function getThemePreference(): OsThemePreference {
	if (typeof localStorage === "undefined" || localStorage === null)
		return "system";
	const stored = localStorage.getItem(OS_THEME_STORAGE_KEY);
	return stored === "light" || stored === "dark" ? stored : "system";
}

export function resolveThemeMode(
	preference: OsThemePreference = getThemePreference(),
): OsThemeMode {
	return preference === "system" ? getSystemMode() : preference;
}

function applyResolvedMode(mode: OsThemeMode): void {
	const root = document.documentElement;
	root.dataset.theme = "tedix";
	root.dataset.mode = mode;
	root.classList.toggle("dark", mode === "dark");
	applyOrganizationTheme(mode);
}

const listeners = new Set<() => void>();
const userThemeListeners = new Set<(preference: OsThemePreference) => void>();
let currentPreference: OsThemePreference =
	typeof window === "undefined" ? "system" : getThemePreference();

function notify() {
	for (const listener of listeners) listener();
}

/** Subscribe to explicit user theme changes from chrome controls so durable preferences can persist them. */
export function subscribeUserThemeChange(
	listener: (preference: OsThemePreference) => void,
): () => void {
	userThemeListeners.add(listener);
	return () => {
		userThemeListeners.delete(listener);
	};
}

function setUserThemePreference(preference: OsThemePreference): void {
	setThemePreference(preference);
	for (const listener of userThemeListeners) listener(preference);
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function getSnapshot(): OsThemePreference {
	return currentPreference;
}

function getResolvedSnapshot(): OsThemeMode {
	return resolveThemeMode(currentPreference);
}

export function setThemePreference(preference: OsThemePreference): void {
	currentPreference = preference;
	// `getThemePreference` has always guarded the read; the write did not, and
	// it only ever ran from a click in a real browser. Hydrating the durable
	// server preference calls this on MOUNT, so any environment without
	// localStorage (SSR, a test runner, a hardened profile) now reaches it —
	// and an unguarded write there threw before the theme was ever applied.
	if (typeof localStorage !== "undefined" && localStorage !== null) {
		if (preference === "system") {
			localStorage.removeItem(OS_THEME_STORAGE_KEY);
		} else {
			localStorage.setItem(OS_THEME_STORAGE_KEY, preference);
		}
	}
	applyResolvedMode(resolveThemeMode(preference));
	notify();
}

/**
 * Bootstraps the theme on the document root and keeps the resolved mode in
 * sync with OS-level appearance changes while the preference is "system".
 * Called once from main.tsx before the first render.
 */
export function applyTedixOsTheme(): void {
	const mode = resolveThemeMode(currentPreference);
	applyResolvedMode(mode);
	hydrateCachedOrganizationTheme(mode);
	window
		.matchMedia("(prefers-color-scheme: dark)")
		.addEventListener("change", () => {
			if (currentPreference !== "system") return;
			applyResolvedMode(getSystemMode());
			notify();
		});
}

const guestListeners = new Set<() => void>();
let guestOverride: OsThemeMode | null | undefined;

function readStoredGuestOverride(): OsThemeMode | null {
	if (typeof window === "undefined") return null;
	try {
		const stored = window.sessionStorage.getItem(OS_GUEST_THEME_STORAGE_KEY);
		return stored === "light" || stored === "dark" ? stored : null;
	} catch {
		return null;
	}
}

export function getGuestThemeOverride(): OsThemeMode | null {
	if (guestOverride === undefined) guestOverride = readStoredGuestOverride();
	return guestOverride;
}

export function resolveGuestThemeMode(): OsThemeMode {
	return getGuestThemeOverride() ?? getSystemMode();
}

function applyGuestMode(mode: OsThemeMode): void {
	const root = document.documentElement;
	root.dataset.theme = "tedix";
	root.dataset.mode = mode;
	root.classList.toggle("dark", mode === "dark");
	hydrateCachedOrganizationTheme(mode);
}

function notifyGuest() {
	for (const listener of guestListeners) listener();
}

function subscribeGuest(listener: () => void) {
	guestListeners.add(listener);
	return () => {
		guestListeners.delete(listener);
	};
}

export function setGuestThemeOverride(mode: OsThemeMode | null): void {
	guestOverride = mode;
	if (typeof window !== "undefined") {
		try {
			if (mode === null)
				window.sessionStorage.removeItem(OS_GUEST_THEME_STORAGE_KEY);
			else window.sessionStorage.setItem(OS_GUEST_THEME_STORAGE_KEY, mode);
		} catch {
			/* Storage may be blocked in hardened guest profiles. */
		}
	}
	applyGuestMode(resolveGuestThemeMode());
	notifyGuest();
}

/**
 * Pages a visitor opens without an account (share links, blueprint pages)
 * follow the device rather than a member's saved choice, unless the visitor
 * explicitly toggled light/dark in this tab. `applyTedixOsTheme` already
 * wrote the cached organization palette for the saved mode, so the palette is
 * written again for the visitor's mode: a dark `.dark` class over a light
 * palette resolves every `light-dark()` to its dark branch and renders a
 * document's ink in the paper's colour.
 */
export function followDeviceTheme(): () => void {
	// Re-read storage in case sessionStorage changed between navigations/tests.
	guestOverride = readStoredGuestOverride();
	const media = window.matchMedia("(prefers-color-scheme: dark)");
	const apply = () => {
		applyGuestMode(resolveGuestThemeMode());
		notifyGuest();
	};
	apply();
	media.addEventListener("change", apply);
	return () => {
		media.removeEventListener("change", apply);
		applyResolvedMode(resolveThemeMode(currentPreference));
	};
}

/** Theme control hook for shared/visitor pages without touching member preferences. */
export function useGuestTheme() {
	const mode = useSyncExternalStore(
		subscribeGuest,
		resolveGuestThemeMode,
		() => "light" as const,
	);
	const toggle = useCallback(() => {
		setGuestThemeOverride(
			resolveGuestThemeMode() === "dark" ? "light" : "dark",
		);
	}, []);
	return { mode, setMode: setGuestThemeOverride, toggle } as const;
}

const gadgetListeners = new Set<() => void>();
const gadgetOverrides = new Map<string, OsThemeMode | null>();

function readStoredGadgetOverride(workspaceId: string): OsThemeMode | null {
	if (
		!workspaceId ||
		typeof localStorage === "undefined" ||
		localStorage === null
	)
		return null;
	try {
		const stored = localStorage.getItem(
			`${OS_GADGET_THEME_STORAGE_PREFIX}${workspaceId}`,
		);
		return stored === "light" || stored === "dark" ? stored : null;
	} catch {
		return null;
	}
}

export function getWorkspaceGadgetThemeOverride(
	workspaceId: string,
): OsThemeMode | null {
	if (!workspaceId) return null;
	if (!gadgetOverrides.has(workspaceId)) {
		gadgetOverrides.set(workspaceId, readStoredGadgetOverride(workspaceId));
	}
	return gadgetOverrides.get(workspaceId) ?? null;
}

export function resolveWorkspaceGadgetThemeMode(
	workspaceId: string,
): OsThemeMode {
	return (
		getWorkspaceGadgetThemeOverride(workspaceId) ??
		resolveThemeMode(currentPreference)
	);
}

function subscribeGadget(listener: () => void) {
	gadgetListeners.add(listener);
	listeners.add(listener);
	return () => {
		gadgetListeners.delete(listener);
		listeners.delete(listener);
	};
}

export function setWorkspaceGadgetThemeOverride(
	workspaceId: string,
	mode: OsThemeMode | null,
): void {
	if (!workspaceId) return;
	gadgetOverrides.set(workspaceId, mode);
	if (typeof localStorage !== "undefined" && localStorage !== null) {
		try {
			const key = `${OS_GADGET_THEME_STORAGE_PREFIX}${workspaceId}`;
			if (mode === null) localStorage.removeItem(key);
			else localStorage.setItem(key, mode);
		} catch {
			/* Storage may be unavailable in restricted contexts. */
		}
	}
	for (const listener of gadgetListeners) listener();
}

/**
 * Light/dark toggle scoped to a workspace's gadgets (runtime apps and MCP
 * widgets) so switching a gadget's appearance never flips the Tedix OS shell.
 */
export function useWorkspaceGadgetTheme(workspaceId: string) {
	const getMode = useCallback(
		() => resolveWorkspaceGadgetThemeMode(workspaceId),
		[workspaceId],
	);
	const mode = useSyncExternalStore(
		subscribeGadget,
		getMode,
		() => "light" as const,
	);
	const toggle = useCallback(() => {
		const next =
			resolveWorkspaceGadgetThemeMode(workspaceId) === "dark"
				? "light"
				: "dark";
		setWorkspaceGadgetThemeOverride(workspaceId, next);
	}, [workspaceId]);
	const setMode = useCallback(
		(next: OsThemeMode | null) =>
			setWorkspaceGadgetThemeOverride(workspaceId, next),
		[workspaceId],
	);
	return { mode, setMode, toggle } as const;
}

/** Theme preference hook for chrome controls. */
export function useOsTheme() {
	const preference = useSyncExternalStore(
		subscribe,
		getSnapshot,
		() => "system" as const,
	);
	const mode = useSyncExternalStore(
		subscribe,
		getResolvedSnapshot,
		() => "light" as const,
	);

	const cycleTheme = useCallback(() => {
		setUserThemePreference(CYCLE[getSnapshot()]);
	}, []);

	const toggleTheme = useCallback(() => {
		setUserThemePreference(getResolvedSnapshot() === "dark" ? "light" : "dark");
	}, []);

	return {
		cycleTheme,
		mode,
		preference,
		setTheme: setUserThemePreference,
		toggleTheme,
	} as const;
}
