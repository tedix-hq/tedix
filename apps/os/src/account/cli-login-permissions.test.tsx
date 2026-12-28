import type { HumanConsentPreset } from "@tedix/mcp-shared/auth/consent-scopes";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	CliLoginPermissions,
	defaultCliLoginScopes,
} from "./cli-login-permissions";

it("starts a Mac app sign-in with write access but no platform administration", () => {
	expect(defaultCliLoginScopes()).not.toContain("mcp:work.write");
	const tasks = defaultCliLoginScopes("tasks");
	expect(tasks).toContain("mcp:work.write");
	expect(tasks.filter((scope) => scope.endsWith(".admin"))).toEqual([]);
	expect(tasks).not.toContain("platform:admin");
});

it("keeps platform administration selected when switching to All", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const onScopesChange = vi.fn<(scopes: string[]) => void>();

	function Permissions({ eligible = false }: { eligible?: boolean }) {
		const [scopes, setScopes] = useState(defaultCliLoginScopes);
		const [preset, setPreset] = useState<HumanConsentPreset>("read");
		return (
			<CliLoginPermissions
				canSelectPlatformAdministration={eligible}
				value={scopes}
				onChange={(next) => {
					onScopesChange(next);
					setScopes(next);
				}}
				preset={preset}
				onPresetChange={setPreset}
			/>
		);
	}

	try {
		await act(async () => root.render(<Permissions />));
		expect(container.textContent).not.toContain("Platform administration");
		await act(async () => root.render(<Permissions eligible />));
		const checkbox = container.querySelector<HTMLElement>('[role="checkbox"]');
		const input = container.querySelector<HTMLInputElement>(
			'input[type="checkbox"]',
		);
		const all = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "All",
		);
		if (!checkbox || !input || !all)
			throw new Error("Missing CLI login permission controls");

		await act(async () => input.click());
		expect(checkbox.getAttribute("aria-checked")).toBe("true");

		await act(async () => all.click());
		expect(all.getAttribute("aria-pressed")).toBe("true");
		expect(checkbox.getAttribute("aria-checked")).toBe("true");
		expect(onScopesChange.mock.lastCall?.[0]).toContain("platform:admin");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
