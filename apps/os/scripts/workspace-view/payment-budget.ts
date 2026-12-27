import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
	McpPaymentListPoliciesOutputSchema,
	McpPaymentSetBudgetPolicyOutputSchema,
} from "@tedix/api-contract/schemas/mcp-payments";
import type { Page, Response } from "playwright";

/** No app or tool has these names, so the budget never limits a real payment. */
const app = "payments-verification";
const tool = "verify-budget";

/**
 * Sets and disables one budget in Payments with the page's own buttons, signed
 * in as the test admin. Budgets cannot be deleted, so the disabled row stays
 * and the next run sets it again.
 */
export async function checkPaymentBudget(
	page: Page,
	osUrl: string,
	screenshotDir: string,
) {
	const timeout = 20_000;
	const { origin } = new URL(osUrl);
	const rpc = (name: string) =>
		new URL(`/api/rpc/mcpPayments/${name}`, origin).href;
	const listed = async (response: Response) =>
		McpPaymentListPoliciesOutputSchema.parse((await response.json()).json)
			.policies;
	const nextList = () =>
		page.waitForResponse(
			(response) => response.url() === rpc("listPolicies") && response.ok(),
			{ timeout },
		);
	const row = page
		.getByTestId("payment-budget-policy")
		.filter({ hasText: tool })
		.filter({ hasText: app });
	const disableButton = row.getByRole("button", {
		name: `Disable budget for ${tool}`,
		exact: true,
	});
	const open = async () => {
		const [list] = await Promise.all([
			nextList(),
			page.goto(new URL("/admin/payments", osUrl).href, { timeout }),
		]);
		await page
			.getByRole("heading", { name: "Agent payments", exact: true })
			.first()
			.waitFor({ timeout });
		return listed(list);
	};

	await mkdir(screenshotDir, { recursive: true });
	await page.setViewportSize({ width: 1440, height: 1000 });
	const before = (await open()).find(
		(policy) => policy.appSlug === app && policy.toolId === tool,
	);
	// A new amount each run, so the row cannot be left over from the last one.
	const amount = before?.maxAmount === "0.37" ? "0.38" : "0.37";

	/** Clicks, then waits for the write, the refreshed list and the row. */
	const change = async (
		operation: "setBudgetPolicy" | "disablePolicy",
		button: ReturnType<Page["getByRole"]>,
	) => {
		const enabled = operation === "setBudgetPolicy";
		const refreshed = page.waitForResponse(
			async (response) =>
				response.url() === rpc("listPolicies") &&
				response.ok() &&
				(await listed(response)).some(
					(policy) =>
						policy.appSlug === app &&
						policy.toolId === tool &&
						policy.enabled === enabled &&
						policy.maxAmount === amount,
				),
			{ timeout },
		);
		const [write] = await Promise.all([
			page.waitForResponse((response) => response.url() === rpc(operation), {
				timeout,
			}),
			button.click({ timeout }),
			// Reported below, after the write's own result.
			refreshed.catch(() => null),
		]);
		if (!write.ok())
			throw new Error(`${operation} was refused (HTTP ${write.status()}).`);
		const { policy } = McpPaymentSetBudgetPolicyOutputSchema.parse(
			(await write.json()).json,
		);
		await refreshed;
		await row
			.getByText(enabled ? "Active" : "Disabled", { exact: true })
			.waitFor({ timeout });
		await row.getByText(`${amount} USDC`, { exact: true }).waitFor({ timeout });
		await page.getByRole("dialog").waitFor({ state: "hidden", timeout });
		await page.getByRole("alertdialog").waitFor({ state: "hidden", timeout });
		const screenshot = join(
			screenshotDir,
			`payment-budget-${enabled ? "active" : "disabled"}.png`,
		);
		await page.screenshot({ path: screenshot, fullPage: true });
		return {
			policyId: policy.id,
			enabled: policy.enabled,
			row: (await row.innerText()).replace(/\s+/g, " "),
			requestId: write.headers()["cf-ray"] ?? null,
			refreshedRequestId: (await refreshed).headers()["cf-ray"] ?? null,
			screenshot,
		};
	};

	await page
		.getByRole("button", { name: "Set budget", exact: true })
		.click({ timeout });
	const form = page.getByRole("dialog");
	await form.getByLabel("App", { exact: true }).fill(app, { timeout });
	await form.getByLabel("Tool", { exact: true }).fill(tool, { timeout });
	await form
		.getByLabel("Budget (USDC)", { exact: true })
		.fill(amount, { timeout });
	const set = await change(
		"setBudgetPolicy",
		form.getByRole("button", { name: "Save budget", exact: true }),
	);

	await disableButton.click({ timeout });
	const disabled = await change(
		"disablePolicy",
		page
			.getByRole("alertdialog")
			.getByRole("button", { name: "Disable budget", exact: true }),
	);
	if (await disableButton.count())
		throw new Error("A disabled budget still offers Disable.");

	const saved = (await open()).find((policy) => policy.id === set.policyId);
	if (saved?.enabled !== false || disabled.policyId !== set.policyId)
		throw new Error("The budget was not disabled after reloading Payments.");
	await row.getByText("Disabled", { exact: true }).waitFor({ timeout });
	return {
		paymentsUrl: page.url(),
		existedBefore: Boolean(before),
		amount,
		set,
		disabled,
		disabledAfterReload: true,
	};
}
