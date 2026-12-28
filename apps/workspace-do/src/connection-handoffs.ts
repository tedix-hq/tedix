import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
import * as z from "zod";

const id = z.string().trim().min(1).max(200);
const connectionScope = z.enum(["organization", "personal"]);
const account = { providerId: id, connectionScope };

/** Steps only a person takes, each with what its page needs to open. */
const HandoffSchema = z.discriminatedUnion("task", [
	z.strictObject({ task: z.literal("connect_account"), ...account }),
	z.strictObject({ task: z.literal("enter_api_key"), ...account }),
	z.strictObject({
		task: z.literal("disconnect_account"),
		service: id,
		connectionScope,
	}),
	z.strictObject({ task: z.literal("account_access") }),
	z.strictObject({
		task: z.literal("add_mcp_server"),
		server: z
			.url({ protocol: /^https$/ })
			.max(2048)
			.refine((server) => {
				const url = new URL(server);
				return !url.username && !url.password && !url.search;
			}, "Leave keys and sign-in details out of the address."),
		serverName: z.string().trim().min(1).max(100).optional(),
	}),
	z.strictObject({ task: z.literal("app_secrets"), appId: z.uuid() }),
	z.strictObject({ task: z.literal("app_tool_reviews"), appId: z.uuid() }),
	z.strictObject({ task: z.literal("delete_app"), appId: z.uuid() }),
	z.strictObject({ task: z.literal("tedi_credentials"), tediId: z.uuid() }),
	z.strictObject({ task: z.literal("saved_sign_ins") }),
	z.strictObject({ task: z.literal("tool_rules") }),
	z.strictObject({ task: z.literal("network_checks") }),
]);

const connectionsPage = (scope: "organization" | "personal") =>
	`/${scope === "personal" ? "account" : "admin"}/connections`;

/** The page and control for a step the agent must leave to the person. */
export function connectionHandoff(input: unknown): {
	url: string;
	steps: string;
} {
	const request = HandoffSchema.parse(input);
	switch (request.task) {
		case "connect_account":
		case "enter_api_key":
			return {
				url: buildConnectionSetupUrl({
					providerId: request.providerId,
					scope: request.connectionScope === "personal" ? "user" : "tenant",
				}),
				steps:
					request.task === "connect_account"
						? "Review the account, then sign in and give consent with the service."
						: "Continue from the review to the key dialog on this page. Never paste a key in the chat.",
			};
		case "disconnect_account":
			return {
				url: `${connectionsPage(request.connectionScope)}?${new URLSearchParams({ q: request.service })}`,
				steps:
					"Open the account, choose Disconnect, then confirm in the dialog.",
			};
		case "account_access":
			return {
				url: connectionsPage("organization"),
				steps:
					"Open the account to choose who can use it, or which repositories it is limited to, then save.",
			};
		case "add_mcp_server":
			return {
				url: `${connectionsPage("organization")}?${new URLSearchParams({
					server: request.server,
					...(request.serverName ? { serverName: request.serverName } : {}),
				})}`,
				steps:
					"Check the server address in the Add MCP server dialog, choose how to sign in, then choose Add server.",
			};
		case "app_secrets":
			return {
				url: `/apps/${request.appId}/settings`,
				steps: "Use the Secrets section. Never paste a secret in the chat.",
			};
		case "app_tool_reviews":
			return {
				url: `/apps/${request.appId}/tools`,
				steps:
					"Under Changes waiting for review, open the approval to accept or reject the changed tools.",
			};
		case "delete_app":
			return {
				url: `/apps/${request.appId}/settings`,
				steps: "Choose Delete app and confirm.",
			};
		case "tedi_credentials":
			return {
				url: `/team/${request.tediId}/settings`,
				steps:
					"Use the Encrypted credentials section. Never paste a credential in the chat.",
			};
		case "saved_sign_ins":
			return {
				url: "/account/settings",
				steps:
					"Under Saved sign-ins, remove a site or stop one tedi from using it.",
			};
		case "tool_rules":
			return {
				url: "/work?tab=needs-you&type=approvals&approvals=auto",
				steps:
					"Choose which tools can run without asking. An agent cannot change this for itself.",
			};
		case "network_checks":
			return {
				url: connectionsPage("organization"),
				steps: "Open the Advanced section and use Check MCP traffic.",
			};
	}
}
