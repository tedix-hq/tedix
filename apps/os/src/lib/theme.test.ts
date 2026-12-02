import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { OS_ORGANIZATION_THEME_CACHE_KEY } from "./organization-theme";
import {
	followDeviceTheme,
	OS_GADGET_THEME_STORAGE_PREFIX,
	OS_GUEST_THEME_STORAGE_KEY,
	resolveWorkspaceGadgetThemeMode,
	setGuestThemeOverride,
	setThemePreference,
	setWorkspaceGadgetThemeOverride,
} from "./theme";

afterEach(() => {
	setThemePreference("system");
	setGuestThemeOverride(null);
	setWorkspaceGadgetThemeOverride("ws-1", null);
	localStorage.removeItem(OS_ORGANIZATION_THEME_CACHE_KEY);
	localStorage.removeItem(`${OS_GADGET_THEME_STORAGE_PREFIX}ws-1`);
	sessionStorage.removeItem(OS_GUEST_THEME_STORAGE_KEY);
	document.documentElement.removeAttribute("style");
	vi.unstubAllGlobals();
});

describe("OS theme contract", () => {
	it("switches dark mode on data-mode only without setting .dark", () => {
		setThemePreference("dark");
		expect(document.documentElement.dataset.mode).toBe("dark");
		expect(document.documentElement.classList.contains("dark")).toBe(false);

		setThemePreference("light");
		expect(document.documentElement.dataset.mode).toBe("light");
		expect(document.documentElement.classList.contains("dark")).toBe(false);
	});

	it("writes the cached organization palette for the device's mode on a visitor page", () => {
		localStorage.setItem(
			OS_ORGANIZATION_THEME_CACHE_KEY,
			JSON.stringify({
				version: 4,
				light: {
					variables: { "--background": "#fbfbfb" },
					colorScheme: "light",
				},
				dark: { variables: { "--background": "#030303" }, colorScheme: "dark" },
			}),
		);
		// A member saved Light, so the app wrote the light palette first.
		setThemePreference("light");
		document.documentElement.style.setProperty("--background", "#fbfbfb");
		document.documentElement.style.setProperty("color-scheme", "light");
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: query.includes("dark"),
			addEventListener: () => {},
			removeEventListener: () => {},
		}));

		const stop = followDeviceTheme();
		const root = document.documentElement;
		expect(root.dataset.mode).toBe("dark");
		expect(root.classList.contains("dark")).toBe(false);
		expect(root.style.getPropertyValue("--background")).toBe("#030303");
		expect(root.style.getPropertyValue("color-scheme")).toBe("dark");
		stop();
	});

	it("lets a visitor override light/dark in sessionStorage without changing member preferences", () => {
		setThemePreference("dark");
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: query.includes("dark"),
			addEventListener: () => {},
			removeEventListener: () => {},
		}));

		const stop = followDeviceTheme();
		expect(document.documentElement.dataset.mode).toBe("dark");

		setGuestThemeOverride("light");
		expect(document.documentElement.dataset.mode).toBe("light");
		expect(document.documentElement.classList.contains("dark")).toBe(false);
		expect(sessionStorage.getItem(OS_GUEST_THEME_STORAGE_KEY)).toBe("light");
		expect(localStorage.getItem("tedix-os-theme")).toBe("dark");
		stop();
		expect(document.documentElement.dataset.mode).toBe("dark");
	});

	it("overrides workspace gadget mode without changing the Tedix OS shell", () => {
		setThemePreference("dark");
		expect(document.documentElement.dataset.mode).toBe("dark");
		expect(resolveWorkspaceGadgetThemeMode("ws-1")).toBe("dark");

		setWorkspaceGadgetThemeOverride("ws-1", "light");
		expect(resolveWorkspaceGadgetThemeMode("ws-1")).toBe("light");
		expect(document.documentElement.dataset.mode).toBe("dark");
		expect(document.documentElement.classList.contains("dark")).toBe(false);
		expect(localStorage.getItem("tedix-os-theme")).toBe("dark");
	});
});
