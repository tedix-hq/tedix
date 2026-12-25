import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";
import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import {
	providerStatus,
	StatusBadge,
	type ProviderStatus,
} from "./coding-models-status";
import { errorText, type ProviderSpend } from "./coding-models-shared";

it("shows plain text for object rejections and raw transport failures", () => {
	const fallback = "The request failed. Try again.";
	expect(errorText({ code: "INTERNAL" })).toBe(fallback);
	expect(errorText(new TypeError("Failed to fetch"))).toBe(fallback);
	expect(errorText(new Error("Provider is disabled"))).toBe(
		"Provider is disabled",
	);
});

const spend = (costUsd: number): ProviderSpend => ({
	costUsd,
	calls: 3,
	lastSuccessAt: "2026-12-01T00:00:00.000Z",
	lastErrorAt: null,
	lastErrorModel: null,
	daily: [],
	models: [],
});

it("shows Spend limit reached ahead of Working once spend meets the limit", () => {
	const provider = {
		enabled: true,
		monthlySpendLimitUsd: 10,
	} as RunnerProvider;
	const check = { checkedAt: "2026-12-01T00:00:00.000Z", ok: true };
	expect(providerStatus(provider, undefined, spend(10), check).label).toBe(
		"Spend limit reached",
	);
	expect(providerStatus(provider, undefined, spend(12), undefined).label).toBe(
		"Spend limit reached",
	);
	expect(providerStatus(provider, undefined, spend(9.99), check).label).toBe(
		"Working",
	);
	expect(
		providerStatus({ ...provider, enabled: false }, undefined, spend(12), check)
			.label,
	).toBe("Off");
});

it("shows gateway test evidence until a newer call fails", () => {
	const provider = { enabled: true, kind: "gateway" } as RunnerProvider;
	const check = { checkedAt: "2026-12-01T10:00:00.000Z", ok: true };
	expect(providerStatus(provider, undefined, undefined, check).label).toBe(
		"Working",
	);
	expect(
		providerStatus(
			provider,
			undefined,
			{ ...spend(1), lastErrorAt: "2026-12-01T11:00:00.000Z" },
			check,
		).label,
	).toBe("Error");
});

it("lets keyboard users focus the status and read its detail", async () => {
	const status: ProviderStatus = {
		label: "Error",
		variant: "error",
		detail: "The scheduled connection check failed.",
	};
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<StatusBadge status={status} />
				</TooltipProvider>,
			),
		);
		const trigger = [...host.querySelectorAll<HTMLElement>("[tabindex]")].find(
			(el) => el.textContent === "Error",
		)!;
		expect(trigger.tabIndex).toBe(0);
		const description = trigger
			.getAttribute("aria-describedby")!
			.split(" ")
			.map((id) => document.getElementById(id)?.textContent)
			.join(" ");
		expect(description).toBe(status.detail);

		await act(async () => trigger.focus());
		expect(document.activeElement).toBe(trigger);
		expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
			status.detail,
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
