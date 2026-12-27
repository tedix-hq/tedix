import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { KumoLinkProvider } from "@/components/kumo/link-provider";
import { OrganizationOnboardingForm } from "./organization-onboarding-form";

const completeOsOnboarding = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: { organizations: { completeOsOnboarding } },
}));

it.each([
	{ errorCode: "CONFLICT", canRetry: false },
	{ errorCode: "SERVICE_UNAVAILABLE", canRetry: true },
])("lets the user recover from $errorCode", async ({ errorCode, canRetry }) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const client = new QueryClient();
	const organization = {
		id: "org-1",
		name: "Acme Studio",
		slug: "acme-studio",
	};
	const onComplete = vi.fn();
	completeOsOnboarding
		.mockReset()
		.mockRejectedValueOnce({ code: errorCode })
		.mockResolvedValueOnce(organization);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OrganizationOnboardingForm
						email="person@example.com"
						organization={organization}
						localEvaluation={false}
						onComplete={onComplete}
					/>
				</QueryClientProvider>,
			);
		});

		const submit = container.querySelector<HTMLButtonElement>(
			'button[type="submit"]',
		);
		if (!submit) throw new Error("Missing organization submit button");
		await act(async () => submit.click());
		await act(async () => vi.advanceTimersByTimeAsync(0));

		const retry = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		if (!canRetry) {
			expect(container.textContent).toContain(
				"acme-studio.os.tedix.dev is already taken.",
			);
			expect(retry).toBeUndefined();
			expect(submit.disabled).toBe(false);
			return;
		}

		if (!retry) throw new Error("Missing provisioning retry button");
		await act(async () => retry.click());
		expect(completeOsOnboarding.mock.calls).toEqual([
			[
				{
					organizationId: organization.id,
					name: organization.name,
					slug: organization.slug,
				},
			],
			[
				{
					organizationId: organization.id,
					name: organization.name,
					slug: organization.slug,
				},
			],
		]);
		expect(onComplete).toHaveBeenCalledWith(organization);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	}
});

it("leaves Sign out to the browser instead of the client router", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const client = new QueryClient();
	const page = () => (
		<OrganizationOnboardingForm
			email="person@example.com"
			localEvaluation={false}
			onComplete={vi.fn()}
		/>
	);
	const router = createRouter({
		history: createMemoryHistory({
			initialEntries: ["/account/onboarding?new=1"],
		}),
		routeTree: createRootRoute({ component: page, notFoundComponent: page }),
	});
	// Runs after React and the router have seen the click.
	const browserKeepsClick = vi.fn();
	const onClick = (event: MouseEvent) => {
		browserKeepsClick(!event.defaultPrevented);
		event.preventDefault();
	};
	document.addEventListener("click", onClick);

	try {
		await router.load();
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<KumoLinkProvider>
						<RouterProvider router={router} />
					</KumoLinkProvider>
				</QueryClientProvider>,
			);
		});
		const signOut = [...container.querySelectorAll("a")].find(
			(link) => link.textContent === "Sign out",
		);
		if (!signOut) throw new Error("Missing Sign out link");
		expect(signOut.getAttribute("href")).toBe(
			"/auth/session-broker/start?operation=logout",
		);
		await act(async () => signOut.click());
		expect(browserKeepsClick.mock.calls).toEqual([[true]]);
		expect(router.state.location.pathname).toBe("/account/onboarding");
	} finally {
		document.removeEventListener("click", onClick);
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});
