import type { DirectoryWorkspaceRecord } from "@tedix/api-contract/contracts/directory";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OrganizationSwitcherMenu } from "./os-workspace-switcher";

vi.mock("./os-organization-identity", () => ({}));
vi.mock("@/lib/use-os-preferences", () => ({}));
vi.mock("./admin-layout", () => ({}));

function workspace(
	slug: string,
	state: "ready" | "owner" | "member" | "provisioning" | "missing-handoff",
): DirectoryWorkspaceRecord {
	const provisioned = state === "ready" || state === "missing-handoff";
	return {
		org: {
			organizationId: slug,
			name: slug,
			slug,
			descopeTenantId: state === "provisioning" ? null : slug,
			provisionComplete: state !== "provisioning",
			canEnableOs: state === "owner",
		},
		surfaces: [
			{
				surface: "os",
				provisioned,
				canonicalUrl: provisioned ? `https://${slug}.example.com` : null,
				handoffUrl:
					state === "ready" ? `https://${slug}.example.com/auth/start` : null,
			},
		],
	};
}

it("shows a reason and next step for organizations that cannot be switched to", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const onSwitch = vi.fn();
	const available = workspace("available", "ready");
	try {
		await act(async () =>
			root.render(
				<OrganizationSwitcherMenu
					currentSlug="current"
					isError={false}
					isLoading={false}
					onRetry={vi.fn()}
					onSwitch={onSwitch}
					workspaces={[
						workspace("current", "ready"),
						available,
						workspace("personal", "owner"),
						workspace("shared", "member"),
						workspace("new", "provisioning"),
						workspace("missing-handoff", "missing-handoff"),
					]}
				/>,
			),
		);
		await act(async () =>
			host
				.querySelector('button[aria-label="Switch organization"]')!
				.dispatchEvent(
					new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
				),
		);
		const row = (slug: string) =>
			document.querySelector<HTMLElement>(`[data-org-row="${slug}"]`)!;

		const personal = row("personal");
		expect(personal.textContent).toContain(
			"Tedix OS isn’t set up. Set up in Organizations.",
		);
		expect(personal.getAttribute("href")).toBe("/account/organizations");

		for (const [slug, hint] of [
			["shared", "Ask an organization owner"],
			["new", "Organization still setting up"],
			["missing-handoff", "Refresh and try again"],
		] as const) {
			const item = row(slug);
			expect(item.textContent).toContain(hint);
			expect(item.getAttribute("aria-disabled")).toBe("true");
			await act(async () => item.click());
		}
		expect(onSwitch).not.toHaveBeenCalled();

		await act(async () => row("available").click());
		expect(onSwitch).toHaveBeenCalledExactlyOnceWith(available, "os");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
