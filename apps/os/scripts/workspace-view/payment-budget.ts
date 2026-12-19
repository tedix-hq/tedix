import { join } from "node:path";
import {
	McpPaymentListPoliciesOutputSchema,
	McpPaymentSetBudgetPolicyOutputSchema,
} from "@tedix/api-contract/schemas/mcp-payments";
import type { Page, Response } from "playwright";
import * as z from "zod";

export async function checkPaymentBudget(
	page: Page,
	origin: string,
	dir: string,
	timeout: number,
	amount: string,
) {
	const listUrl = new URL("/api/rpc/mcpPayments/listPolicies", origin).href;
	const receipt = (response: Response) =>
		z.uuid().parse(response.headers()["x-tedix-gateway-execution-id"]);
	const write = async (operation: string, submit: () => Promise<void>) => {
		const url = new URL(`/api/rpc/mcpPayments/${operation}`, origin).href;
		const [response] = await Promise.all([
			page.waitForResponse((response) => response.url() === url, { timeout }),
			submit(),
		]);
		if (!response.ok())
			throw new Error(
				`The Payments test budget change was refused (HTTP ${response.status()}).`,
			);
		const { policy } = McpPaymentSetBudgetPolicyOutputSchema.parse(
			(await response.json()).json,
		);
		return { policy, executionId: receipt(response) };
	};
	const change = async (
		enabled: boolean,
		mutate: () => ReturnType<typeof write>,
		id?: string,
	) => {
		const [refreshed, result] = await Promise.all([
			page.waitForResponse(
				async (response) => {
					if (response.url() !== listUrl || !response.ok()) return false;
					const result = McpPaymentListPoliciesOutputSchema.safeParse(
						(await response.json()).json,
					);
					return (
						result.success &&
						result.data.verificationBudget === true &&
						result.data.policies.some(
							(policy) =>
								(!id || policy.id === id) &&
								policy.enabled === enabled &&
								policy.maxAmount === amount,
						)
					);
				},
				{ timeout },
			),
			mutate(),
		]);
		const resultList = McpPaymentListPoliciesOutputSchema.parse(
			(await refreshed.json()).json,
		);
		if (
			result.policy.enabled !== enabled ||
			result.policy.maxAmount !== amount ||
			!resultList.policies.some((policy) => policy.id === result.policy.id)
		)
			throw new Error(
				"The changed Payments test budget did not appear in the refreshed list.",
			);
		const row = page.getByTestId("payment-budget-policy").filter({
			hasText: "verify-budget",
		});
		await row
			.getByText(enabled ? "Active" : "Disabled", { exact: true })
			.waitFor({ timeout });
		await row.getByText(`${amount} USDC`, { exact: true }).waitFor({ timeout });
		const screenshot = join(
			dir,
			`payment-budget-${enabled ? "active" : "disabled"}.png`,
		);
		await page.screenshot({ path: screenshot, fullPage: true });
		return { ...result, refreshedExecutionId: receipt(refreshed), screenshot };
	};
	await page
		.getByRole("button", { name: "Set budget", exact: true })
		.click({ timeout });
	await page
		.getByRole("textbox", { name: "Budget (USDC)", exact: true })
		.fill(amount, { timeout });
	const set = await change(true, () =>
		write("setVerificationBudget", () =>
			page
				.getByRole("button", { name: "Save budget", exact: true })
				.click({ timeout }),
		),
	);
	const disabled = await change(
		false,
		() =>
			write("disableVerificationBudget", () =>
				page
					.getByRole("button", {
						name: "Disable budget for verify-budget",
						exact: true,
					})
					.click({ timeout }),
			),
		set.policy.id,
	);
	return { set, disabled };
}
