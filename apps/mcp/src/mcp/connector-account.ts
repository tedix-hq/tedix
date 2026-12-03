import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ToolJsonSchema } from "@tedix/api-contract/schemas/tools";
import type { AppTool } from "./server-context";

const ACCOUNT_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readRequestedConnectorAccount(input: Record<string, unknown>) {
	if (!Object.hasOwn(input, "_tedixAccount")) return undefined;
	const id = input._tedixAccount;
	if (typeof id !== "string" || !ACCOUNT_ID.test(id))
		throw new Error(
			"_tedixAccount must be a connected account's connectionInstanceId",
		);
	return id;
}

export function connectorAccountSelectionAvailable(config: unknown): boolean {
	if (!isRecord(config) || !isRecord(config.auth)) return false;
	const auth = config.auth;
	const scope = auth.credentialScope ?? auth.scope ?? "tenant";
	return (
		(config.transport === "mcp" || config.transport === "external") &&
		auth.type === "connection" &&
		typeof auth.connectionId === "string" &&
		!auth.connectionInstanceId &&
		(!config._aggregateConnectionInstanceId ||
			config._aggregateAccountSelectable === true) &&
		(scope === "user" || scope === "tenant")
	);
}

export function withConnectorAccountSchema(
	tool: Pick<AppTool, "config">,
	schema: ToolJsonSchema,
): ToolJsonSchema {
	if (!connectorAccountSelectionAvailable(tool.config)) return schema;
	return {
		...schema,
		properties: {
			...schema.properties,
			_tedixAccount: {
				type: "string",
				format: "uuid",
				description:
					"Use this connected account for this call. Pass the connectionInstanceId from get_connections_overview for the connector's provider and scope. Omitting it uses the configured account.",
			},
		},
	};
}
