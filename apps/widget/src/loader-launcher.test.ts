// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { runLoader, type LoaderOptions } from "./loader-harness";

let decode: () => Promise<void> = () => Promise.resolve();

afterEach(() => {
	vi.restoreAllMocks();
	decode = () => Promise.resolve();
	delete (document as { visibilityState?: unknown }).visibilityState;
});

async function launcherFor(
	options: LoaderOptions & {
		decode?: () => Promise<void>;
		hidden?: boolean;
	},
) {
	if (options.decode) decode = options.decode;
	vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(() =>
		decode(),
	);
	let visibility = options.hidden ? "hidden" : "visible";
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => visibility,
	});
	const loader = await runLoader({
		...options,
		dataset: { tedixTenant: "acme" },
	});
	return {
		...loader,
		shell: loader.shell()!,
		launcher: loader.launcher()!,
		show: () => {
			visibility = "visible";
			document.dispatchEvent(new Event("visibilitychange"));
		},
	};
}

const visible = (shell: HTMLElement) =>
	vi.waitFor(() => expect(shell.style.visibility).toBe("visible"));

describe("loader launcher visibility", () => {
	it("reveals a neutral mark, never a platform letter, when branding fails", async () => {
		const { shell, launcher } = await launcherFor({ branding: null });
		await visible(shell);
		expect(launcher.querySelector("svg")).not.toBeNull();
		expect(launcher.textContent).toBe("");
		expect(launcher.querySelector("img")).toBeNull();
	});

	it("reveals rather than stranding the assistant behind a broken logo", async () => {
		const { shell, launcher } = await launcherFor({
			branding: { launcherIconUrl: "https://cdn.acme.example/missing.svg" },
			decode: () => Promise.reject(new Error("decode failed")),
		});
		await visible(shell);
		expect(launcher.querySelector("img")).toBeNull();
		expect(launcher.querySelector("svg")).not.toBeNull();
	});

	it("does not run the give-up clock out while the tab is hidden", async () => {
		// A hidden tab defers image decoding indefinitely. Revealing the neutral
		// mark on the deadline would swap in the decoded logo at the exact
		// moment the visitor switches to the tab.
		let decoded: () => void = () => {};
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { shell, launcher, show } = await launcherFor({
			branding: { launcherIconUrl: "https://cdn.acme.example/logo.svg" },
			decode: () => new Promise<void>((resolve) => (decoded = resolve)),
			hidden: true,
		});
		await vi.advanceTimersByTimeAsync(5_000);
		expect(shell.style.visibility).toBe("hidden");
		expect(launcher.childNodes).toHaveLength(0);

		show();
		decoded();
		await vi.advanceTimersByTimeAsync(0);
		vi.useRealTimers();
		await visible(shell);
		expect(launcher.querySelector("img")?.src).toBe(
			"https://cdn.acme.example/logo.svg",
		);
		expect(launcher.querySelector("svg")).toBeNull();
	});

	it("reveals the neutral mark at the deadline when branding is merely slow", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { shell, launcher } = await launcherFor({ pendingFetch: true });
		await vi.advanceTimersByTimeAsync(1_799);
		expect(shell.style.visibility).toBe("hidden");
		await vi.advanceTimersByTimeAsync(1);
		expect(shell.style.visibility).toBe("visible");
		expect(launcher.querySelector("svg")).not.toBeNull();
		vi.useRealTimers();
	});
});
