import { z } from "zod";

const segment = z.string().regex(/^[a-zA-Z0-9:_-]+$/);
const profile = z.strictObject({
	organizationId: z.string().min(1),
	providerId: z.string().min(1),
	originalUsd: z.number().positive(),
	expiresAt: z.iso.datetime(),
	tenantId: z.guid(),
	clientId: z.guid(),
	billingAccountId: segment,
	billingProfileId: segment,
});
type Profile = z.infer<typeof profile> & {
	oidc: { getToken(): Promise<string> };
};

/** Only the operator can bind a billing profile. Policy authors cannot select credentials. */
export function azureCreditProfiles(config?: string, oidc?: Profile["oidc"]) {
	if (!config) return [];
	try {
		const profiles = z.array(profile).parse(JSON.parse(config));
		const pools = new Set<string>();
		const scopes = new Set<string>();
		for (const p of profiles) {
			pools.add(JSON.stringify([p.organizationId, p.providerId]));
			scopes.add(`${p.billingAccountId}/${p.billingProfileId}`.toLowerCase());
		}
		if (pools.size === profiles.length && scopes.size === profiles.length)
			return oidc
				? profiles.map((p) => ({ ...p, oidc }))
				: profiles.length
					? null
					: [];
	} catch {
		// A parse error can contain the billing identifiers.
	}
	return null;
}

const usd = z.object({
	currency: z.literal("USD"),
	value: z.number().nonnegative(),
});
const summary = z.object({
	properties: z.object({
		creditCurrency: z.literal("USD"),
		billingCurrency: z.string().regex(/^[A-Z]{3}$/),
		balanceSummary: z.object({ currentBalance: usd, estimatedBalance: usd }),
		pendingEligibleCharges: usd.extend({ value: z.number() }),
	}),
});
const costs = z.object({
	properties: z.object({
		nextLink: z.null().optional(),
		columns: z.array(z.object({ name: z.string() })),
		rows: z.array(z.array(z.unknown())).length(1),
	}),
});

async function read(
	stage: "exchange" | "balance" | "cost",
	url: string,
	init: RequestInit,
) {
	const response = await fetch(url, {
		...init,
		redirect: "manual",
		signal: AbortSignal.timeout(10_000),
	});
	if (response.status !== 200) {
		// Provider error descriptions may contain tenant, credential or account details.
		const failure = z
			.object({
				error_codes: z.array(z.number().int()).optional(),
				error: z
					.object({ code: z.string().regex(/^[A-Za-z]{2,64}$/) })
					.optional()
					.catch(undefined),
			})
			.safeParse(await response.json().catch(() => null));
		console.warn(
			JSON.stringify({
				event: "azure_credit_read.failed",
				stage,
				status: response.status,
				code: failure.data?.error_codes?.[0] ?? failure.data?.error?.code,
			}),
		);
		throw new Error("Azure billing read failed");
	}
	return response.json();
}

/** Profile-wide charges are a conservative spend estimate, not credited transactions. */
export async function readAzureCredits(p: Profile, from: string, to: string) {
	const token = z.object({ access_token: z.string().min(1) }).parse(
		await read(
			"exchange",
			`https://login.microsoftonline.com/${p.tenantId}/oauth2/v2.0/token`,
			{
				method: "POST",
				body: new URLSearchParams({
					grant_type: "client_credentials",
					scope: "https://management.azure.com/.default",
					client_id: p.clientId,
					client_assertion_type:
						"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
					client_assertion: z
						.string()
						.min(1)
						.parse(await p.oidc.getToken()),
				}),
			},
		),
	);
	const root = `https://management.azure.com/providers/Microsoft.Billing/billingAccounts/${p.billingAccountId}/billingProfiles/${p.billingProfileId}/providers`;
	const headers = {
		Authorization: `Bearer ${token.access_token}`,
		"Content-Type": "application/json",
	};
	const [credit, usage] = await Promise.all([
		read(
			"balance",
			`${root}/Microsoft.Consumption/credits/balanceSummary?api-version=2024-08-01`,
			{ headers },
		),
		read(
			"cost",
			`${root}/Microsoft.CostManagement/query?api-version=2025-03-01`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					type: "ActualCost",
					timeframe: "Custom",
					timePeriod: { from, to },
					dataset: {
						aggregation: { totalCost: { name: "CostUSD", function: "Sum" } },
					},
				}),
			},
		),
	]);
	const { balanceSummary, pendingEligibleCharges, billingCurrency } =
		summary.parse(credit).properties;
	const { columns, rows } = costs.parse(usage).properties;
	const row = rows[0]!;
	const spent = z
		.number()
		.nonnegative()
		.max(10_000_000)
		.parse(row[columns.findIndex((c) => c.name === "CostUSD")]);
	// Currency describes the invoice even when the requested measure is CostUSD.
	if (
		row[columns.findIndex((c) => c.name === "Currency")] !== billingCurrency ||
		balanceSummary.currentBalance.value > p.originalUsd ||
		balanceSummary.estimatedBalance.value > p.originalUsd
	)
		throw new Error("Azure profile does not match the USD pool");
	return {
		remaining: Math.max(
			0,
			Math.min(
				balanceSummary.estimatedBalance.value,
				balanceSummary.currentBalance.value -
					Math.abs(pendingEligibleCharges.value),
			),
		),
		spent,
	};
}
