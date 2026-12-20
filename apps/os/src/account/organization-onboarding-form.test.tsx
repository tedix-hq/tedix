import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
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
