// TedixPay/x402 payment ledger and budget tool specs.
import { READ_ONLY, type TediToolSpec } from "./aggregate-tedis-shared";

export const PAYMENT_TOOLS: TediToolSpec[] = [
	{
		name: "list_payment_accounts",
		remoteName: "list_payment_accounts",
		description: "List TedixPay payment accounts scoped to this tedi.",
		inputSchema: {
			type: "object",
			properties: {
				appSlug: { type: "string" },
				status: { type: "string" },
				network: { type: "string" },
				asset: { type: "string" },
				limit: { type: "integer", minimum: 1, maximum: 500 },
			},
			additionalProperties: false,
		},
		annotations: READ_ONLY,
		paramMap: {
			appSlug: "appSlug",
			status: "status",
			network: "network",
			asset: "asset",
			limit: "limit",
		},
		rpcEndpoint: "mcpPayments/listAccounts",
	},
	{
		name: "list_payment_reservations",
		remoteName: "list_payment_reservations",
		description: "List TedixPay/x402 reservations scoped to this tedi.",
		inputSchema: {
			type: "object",
			properties: {
				appSlug: { type: "string" },
				toolId: { type: "string" },
				requirementId: { type: "string" },
				status: { type: "string" },
				limit: { type: "integer", minimum: 1, maximum: 500 },
			},
			additionalProperties: false,
		},
		annotations: READ_ONLY,
		paramMap: {
			appSlug: "appSlug",
			toolId: "toolId",
			requirementId: "requirementId",
			status: "status",
			limit: "limit",
		},
		rpcEndpoint: "mcpPayments/listReservations",
	},
];
