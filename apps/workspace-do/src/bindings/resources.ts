import { CallNotApplied } from "../call-failure";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import type { WorkspaceChatDriveInput } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { BindingDeps } from "../bindings";
import { fileActionWrite } from "../file-actions";
import { ACCOUNTS_UNAVAILABLE } from "../prompt";
import { bindingCommon, fileActionFor } from "./common";

/** The longest reason shown on a "Connect" card. */
export const CONNECTION_REASON_MAX_CHARS = 240;

export function buildResourcesBinding(deps: BindingDeps) {
	const common = bindingCommon(deps);
	const data = deps.data;
	const fileAction = fileActionFor(deps);

	const available = async () => {
		if (!deps.availableConnections)
			throw new CallNotApplied(
				"Connection discovery is available only in a turn the person sent",
			);
		const [connections, linked] = await Promise.all([
			deps.availableConnections(),
			data.listResources(),
		]);
		return connections.filter(
			(connection) =>
				(connection.connectedForYou !== false ||
					connection.connectionInstanceId) &&
				!linked.some(
					(source) =>
						source.status === "active" &&
						source.providerId === connection.providerId &&
						source.connectionScope === connection.connectionScope &&
						(source.providerResourceId === connection.id ||
							(connection.connectionInstanceId
								? source.connectionInstanceId ===
									connection.connectionInstanceId
								: !source.connectionInstanceId)),
				),
		);
	};
	function readDrive(request: WorkspaceChatDriveInput["request"]) {
		return (deps.drive ?? accountsUnavailable)(request).then((response) => {
			if (response.status === "refused")
				throw new CallNotApplied(response.message);
			return response.result;
		});
	}
	type DriveArgs<Operation> = Extract<
		WorkspaceChatDriveInput["request"],
		{ operation: Operation }
	>["args"];
	const resources = {
		rename: fileAction("resources", "rename"),
		remove: fileAction("resources", "remove"),
		setWorkspaceIcon: fileAction("resources", "setWorkspaceIcon"),
		list: () => data.listResources(),
		listDriveFiles: (args: DriveArgs<"list">) =>
			readDrive({ operation: "list", args }),
		readDriveFile: (args: DriveArgs<"read">) =>
			readDrive({ operation: "read", args }),
		available,
		requestLink: async (input: { connections: string[]; reason: string }) => {
			if (
				!Array.isArray(input?.connections) ||
				!input.connections.length ||
				input.connections.length > 50 ||
				input.connections.some((id) => typeof id !== "string")
			)
				throw new CallNotApplied(
					"Choose up to 50 connection ids from env.resources.available()",
				);
			if (typeof input.reason !== "string" || !input.reason.trim())
				throw new CallNotApplied(
					"Explain why these connections are needed in one sentence",
				);
			if (!deps.requestLink)
				throw new CallNotApplied(
					"Connections can be proposed only in a chat turn",
				);
			const choices = await available();
			const connections = [...new Set(input.connections)].map((id) => {
				const connection = choices.find((choice) => choice.id === id);
				if (!connection?.connectedForYou)
					throw new CallNotApplied(
						"Choose a connected account from env.resources.available()",
					);
				return connection;
			});
			deps.requestLink({
				connections,
				reason: input.reason.trim().slice(0, CONNECTION_REASON_MAX_CHARS),
			});
			return {
				requested: true,
				message:
					"The chat shows one card with the proposed connections. Nothing is added until the person clicks Add to workspace. The next turn can see added sources in env.resources.list().",
			};
		},
		// Changes nothing: it only puts a card in the chat. A request that
		// cannot lead anywhere shows no card and says what to do instead.
		requestConnection: async (input: {
			resourceId?: unknown;
			providerId?: unknown;
			connectionScope?: "personal" | "organization";
			reason?: unknown;
		}) => {
			if (typeof input?.resourceId !== "string" || !input.resourceId) {
				if (typeof input?.providerId !== "string" || !input.providerId)
					throw new CallNotApplied(
						"Name the source by its resourceId or the service by providerId",
					);
				if (!deps.availableConnections || !deps.requestConnection)
					throw new CallNotApplied(
						"A connection can be asked for only in a chat turn the person sent",
					);
				const choices = (await deps.availableConnections()).filter(
					(choice) => choice.providerId === input.providerId,
				);
				const connection = choices.find(
					(choice) =>
						choice.providerId === input.providerId &&
						(!input.connectionScope ||
							choice.connectionScope === input.connectionScope),
				);
				if (!connection)
					throw new CallNotApplied(
						"This provider or connection scope is unavailable",
					);
				if (
					choices.some(
						(choice) =>
							choice.providerId === connection.providerId &&
							choice.connectionScope === connection.connectionScope &&
							choice.connectedForYou,
					)
				)
					return {
						requested: false,
						message:
							"That service is already connected. Use env.resources.available() and propose linking its account.",
					};
				deps.requestConnection({
					resourceId: `provider:${connection.id}`,
					resourceName: connection.service,
					providerId: connection.providerId,
					service: connection.service,
					connectionScope: connection.connectionScope,
					...(typeof input.reason === "string"
						? {
								reason: input.reason
									.trim()
									.slice(0, CONNECTION_REASON_MAX_CHARS),
							}
						: {}),
				});
				return {
					requested: true,
					message:
						"The chat shows a Connect card. Sign-in and consent belong to the person.",
				};
			}
			const resource = (await data.listResources()).find(
				(item) => item.id === input.resourceId,
			);
			if (!resource)
				throw new CallNotApplied(
					"No connected source has that id. List them with env.resources.list().",
				);
			if (resource.connectedForYou === null)
				return {
					requested: false as const,
					message: `${resource.name} needs no account, so there is nothing to connect.`,
				};
			if (resource.connectedForYou)
				return {
					requested: false as const,
					message: `The ${resource.service} account for ${resource.name} is already connected.`,
				};
			if (!deps.requestConnection)
				throw new CallNotApplied(
					"A connection can be asked for only in a chat turn",
				);
			const reason =
				typeof input.reason === "string"
					? input.reason.trim().slice(0, CONNECTION_REASON_MAX_CHARS)
					: "";
			deps.requestConnection({
				resourceId: resource.id,
				resourceName: resource.name,
				providerId: resource.providerId,
				service: resource.service,
				connectionScope: resource.connectionScope,
				...(reason ? { reason } : {}),
			});
			return {
				requested: true as const,
				message:
					resource.connectionScope === "personal"
						? `The chat now shows a "Connect ${resource.service}" card. Say in one sentence that the person can connect their own ${resource.service} account there. Do not ask again in this answer.`
						: `The chat now shows a "Connect ${resource.service}" card. Say in one sentence that an organization admin connects the shared ${resource.service} account there. Do not ask again in this answer.`,
			};
		},
	};

	return wrapBinding(resources, {
		...common,
		resource: "resource",
		methods: {
			rename: fileActionWrite,
			remove: fileActionWrite,
			setWorkspaceIcon: fileActionWrite,
			list: { riskTier: "read", blastRadius: "none" },
			listDriveFiles: { riskTier: "read", blastRadius: "none" },
			readDriveFile: { riskTier: "read", blastRadius: "none" },
			available: { riskTier: "read", blastRadius: "none" },
			requestLink: { riskTier: "read", blastRadius: "none" },
			requestConnection: { riskTier: "read", blastRadius: "none" },
		},
	});
}

export function buildAccountsBinding(deps: BindingDeps) {
	const common = bindingCommon(deps);
	return wrapBinding(
		deps.accounts ?? {
			list: accountsUnavailable,
			describe: accountsUnavailable,
			read: accountsUnavailable,
			write: accountsUnavailable,
		},
		{
			...common,
			actor: deps.accountActor ?? common.actor,
			resource: "connected_account",
			methods: {
				list: { riskTier: "read", blastRadius: "none" },
				describe: { riskTier: "read", blastRadius: "none" },
				read: { riskTier: "read", blastRadius: "none" },
				write: { riskTier: "bounded_write", blastRadius: "single_resource" },
			},
		},
	);
}

function accountsUnavailable(): never {
	throw new CallNotApplied(ACCOUNTS_UNAVAILABLE);
}
