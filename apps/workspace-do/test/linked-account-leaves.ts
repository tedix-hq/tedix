/**
 * In-memory stand-ins for the Postgres-only app and tool reads behind
 * `describeAccount`. Workerd tests have only a D1 binding, so a test seeds
 * `linkedApps` and its file mocks the three query modules with these leaves.
 */

type Routing = {
	connectionProviderId: string;
	connectionInstanceId: string;
	connectionScope: "user" | "tenant";
};

export type LinkedApp = {
	id: string;
	organizationId: string;
	metadata: { mcpConfig: Routing };
	tools: Array<{
		toolId: string;
		enabled: boolean;
		inputSchema: unknown;
		annotations: unknown;
		config: unknown;
	}>;
};

// Shared through globalThis: a module reload must see the same fixtures.
const store = globalThis as { linkedAccountApps?: LinkedApp[] };
export const linkedApps: LinkedApp[] = (store.linkedAccountApps ??= []);

export const referenceLeaf = {
	listAppsReferencingConnectionProvider: async (
		_db: unknown,
		providerId: string,
		options: { organizationId?: string } = {},
	) =>
		linkedApps
			.filter(
				(app) =>
					app.metadata.mcpConfig.connectionProviderId === providerId &&
					(!options.organizationId ||
						app.organizationId === options.organizationId),
			)
			.map((app) => ({ id: app.id, connectionProviderId: providerId })),
};

export const recordLeaf = {
	getAppByIdWithToolsForOrganization: async (
		_db: unknown,
		id: string,
		organizationId: string,
	) => {
		const app = linkedApps.find(
			(row) => row.id === id && row.organizationId === organizationId,
		);
		return app ? { app, tools: app.tools } : null;
	},
};

export const discoveryLeaf = {
	findWorkspaceConnectionTool: async (
		_db: unknown,
		input: Omit<Routing, "connectionProviderId"> & {
			organizationId: string;
			toolName: string;
			providerId: string;
		},
	) => {
		const rows = linkedApps.flatMap((app) => {
			const routing = app.metadata.mcpConfig;
			return app.organizationId === input.organizationId &&
				routing.connectionProviderId === input.providerId &&
				routing.connectionInstanceId === input.connectionInstanceId &&
				routing.connectionScope === input.connectionScope
				? app.tools
						.filter((tool) => tool.toolId === input.toolName)
						.map((tool) => ({ appId: app.id, toolId: tool.toolId }))
				: [];
		});
		return rows.length === 1 ? rows[0] : undefined;
	},
};
