import { Plugs } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { AvailableWorkspaceConnection } from "@tedix/api-contract/schemas/workspace-available-connections";
import {
	useCanManageConnections,
	useCanManagePersonalConnections,
} from "@/lib/connections-permissions";
import { startOauthConnect } from "@/lib/connections-actions";
import {
	connectionProvidersQueryOptions,
	connectionsOverviewQueryOptions,
} from "@/lib/query-options/connections";
import { AppLogo } from "@/components/app-logo";
import {
	buildConnectionCheckUrl,
	buildConnectionSetupUrl,
	missingCapabilities,
} from "@tedix/api-contract/utils/connection-capabilities";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Link } from "@/components/kumo/link";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";
import { osApi } from "@/lib/api";
import { isAuthorizationError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";

function AccountSetup({
	connection,
	refresh,
}: {
	connection: AvailableWorkspaceConnection;
	refresh: () => void;
}) {
	const {
		providerId,
		connectionInstanceId,
		connectionScope,
		missingAccess,
		connectedForYou,
	} = connection;
	const personal = connectionScope === "personal";
	const scope = personal ? "user" : "tenant";
	const manageShared = useCanManageConnections();
	const managePersonal = useCanManagePersonalConnections();
	const allowed = personal ? managePersonal : manageShared;
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		enabled: allowed,
	});
	const provider = providers.data?.data.find((p) => p.appId === providerId);
	const [pending, setPending] = useState(false);
	const [message, setMessage] = useState("");
	const overview = useQuery({
		...connectionsOverviewQueryOptions({ providerId, scope: connectionScope }),
		enabled: allowed && !!missingAccess?.length,
	});
	const row = overview.data?.rows.find(
		(r) =>
			r.provider.appId === providerId &&
			r.scope === scope &&
			r.connectionInstanceId === connectionInstanceId,
	);
	const grants = missingCapabilities(row?.capabilities).filter(
		(g) => missingAccess?.includes(g.label) && g.requiredScopes.length,
	);
	async function connect(scopes?: string[]) {
		setPending(true);
		setMessage("");
		try {
			const result = await startOauthConnect({
				appId: providerId,
				effectiveScope: scope,
				connectionInstanceId,
				registrationMode: provider?.registrationMode,
				scopes,
			});
			if (result === "external")
				setMessage("Finish signing in in your browser, then return here.");
			if (!result) {
				refresh();
				if (missingAccess?.length) void overview.refetch();
			}
		} catch {
			setMessage("Could not finish connecting. Try again.");
		} finally {
			setPending(false);
		}
	}
	if (!allowed)
		return (
			<Text role="caption" tone="secondary">
				{personal
					? "Workspace access is required."
					: "An organization admin manages this account."}
			</Text>
		);
	if (connectedForYou === null || (missingAccess?.length && !grants.length))
		return (
			<Link
				href={buildConnectionCheckUrl(providerId, scope, connectionInstanceId)}
			>
				Check account access
			</Link>
		);
	if (providers.isPending) return null;
	if (
		!provider?.enabled ||
		provider.connectionType !== "oauth" ||
		provider.registrationMode === "invalid" ||
		!provider.supportedScopes.includes(scope)
	)
		return (
			<Link
				href={buildConnectionSetupUrl({
					providerId,
					scope,
					connectionInstanceId,
				})}
			>
				Open account setup
			</Link>
		);
	return (
		<div className="flex flex-wrap items-center gap-2">
			{grants.length ? (
				grants.map((grant) => (
					<Button
						key={grant.id}
						size="sm"
						disabled={pending}
						onClick={() => void connect(grant.requiredScopes)}
					>
						Grant access · {grant.label}
					</Button>
				))
			) : (
				<Button size="sm" disabled={pending} onClick={() => void connect()}>
					Connect {connection.service}
				</Button>
			)}
			{message ? (
				<Text role="caption" tone="secondary">
					<span role="status">{message}</span>
				</Text>
			) : null}
		</div>
	);
}

type LinkResult = {
	added: Array<{ id: string; name: string }>;
	failed: Array<{ id: string; message: string }>;
};

/** Presenting this card has no write effect. Only its button invokes onAdd. */
export function ConnectionLinkCard({
	connections,
	reason,
	added = [],
	onAdd,
	refresh,
	logos,
}: {
	connections: AvailableWorkspaceConnection[];
	reason: string;
	added?: Array<{ id: string; name: string }>;
	refresh: () => void;
	logos?: Map<string, string | null>;
	onAdd: (ids: string[]) => Promise<LinkResult>;
}) {
	const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
	const [result, setResult] = useState<LinkResult>({ added: [], failed: [] });
	const [busy, setBusy] = useState(false);
	const inFlight = useRef(false);
	const [error, setError] = useState("");
	const successes = new Map(
		[...added, ...result.added].map((item) => [item.id, item]),
	);
	const remaining = connections.filter(
		(connection) => !successes.has(connection.id),
	);
	const selected = remaining
		.filter(
			(connection) =>
				connection.connectedForYou === true && !unchecked.has(connection.id),
		)
		.map((connection) => connection.id);
	async function add() {
		if (inFlight.current || !selected.length) return;
		inFlight.current = true;
		setBusy(true);
		setError("");
		try {
			const next = await onAdd(selected);
			setResult((previous) => ({
				added: [...previous.added, ...next.added],
				failed: next.failed,
			}));
		} catch {
			// Server and network errors can carry internals; show a fixed text.
			setError(
				"The connections could not be added. Check your access and try again.",
			);
		} finally {
			inFlight.current = false;
			setBusy(false);
		}
	}
	return (
		<ChatCard
			data-testid="workspace-chat-link"
			icon={<Plugs />}
			title="Add connections to workspace"
			actions={
				remaining.some((c) => c.connectedForYou === true) ? (
					<Button
						size="sm"
						disabled={busy || !selected.length}
						onClick={() => void add()}
					>
						{busy ? "Adding…" : "Add to workspace"}
					</Button>
				) : undefined
			}
		>
			<Text role="body">{reason}</Text>
			<div className="grid gap-2">
				{remaining.map((connection) => (
					<div key={connection.id} className="grid gap-1">
						<div className="flex items-center gap-2">
							<AppLogo
								id={connection.providerId}
								name={connection.service}
								providerLogoUrl={logos?.get(connection.providerId)}
								size="sm"
								decorative
							/>
							<Checkbox
								label={`${connection.service}${connection.label !== connection.service ? ` · ${connection.label}` : ""} (${connection.connectionScope === "personal" ? "Personal" : "Organization"})`}
								checked={
									connection.connectedForYou === true &&
									!unchecked.has(connection.id)
								}
								disabled={busy || connection.connectedForYou !== true}
								onCheckedChange={(checked) =>
									setUnchecked((previous) => {
										const next = new Set(previous);
										if (checked) next.delete(connection.id);
										else next.add(connection.id);
										return next;
									})
								}
							/>
						</div>
						{connection.access.length ? (
							<Text role="caption" tone="secondary">
								Configured capabilities:{" "}
								{[...new Set(connection.access.map(({ label }) => label))].join(
									", ",
								)}
								. Tool approval rules still apply.
							</Text>
						) : null}
						{connection.connectedForYou !== true ||
						connection.missingAccess?.length ? (
							<AccountSetup connection={connection} refresh={refresh} />
						) : null}
					</div>
				))}
			</div>
			{[...successes.values()].map((item) => (
				<Text role="caption" key={item.id}>
					Added {item.name}
				</Text>
			))}
			{result.failed.map((item) => (
				<Text role="caption" tone="error" key={item.id}>
					{item.message}
				</Text>
			))}
			{error ? (
				<Text role="caption" tone="error">
					{error}
				</Text>
			) : null}
			{!remaining.length && !successes.size ? (
				<Text role="caption" tone="secondary">
					These choices are no longer available to you. Ask the agent to check
					your connections again.
				</Text>
			) : null}
		</ChatCard>
	);
}

export function WorkspaceConnectionLinkCard({
	workspaceId,
	request,
}: {
	workspaceId: string;
	request: { connections: string[]; reason: string };
}) {
	const queryClient = useQueryClient();
	const inventory = useQuery({
		...osQuery.osWorkspaces.resources.availableConnections.queryOptions({
			input: { workspaceId },
		}),
		refetchOnWindowFocus: "always",
	});
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		enabled: inventory.isSuccess,
	});
	const sources = useQuery(workspaceResourcesQueryOptions(workspaceId));
	if (inventory.isPending || sources.isPending)
		return (
			<ChatCard
				data-testid="workspace-chat-link"
				icon={<Plugs />}
				title="Add connections to workspace"
				aria-busy
			>
				<Skeleton className="h-5 w-3/4" />
				<Skeleton className="h-5 w-1/2" />
			</ChatCard>
		);
	if (inventory.isError || sources.isError) {
		const error = inventory.error ?? sources.error;
		const refused = isAuthorizationError(error);
		return (
			<LoadError
				title="Connection choices could not be checked"
				help={
					refused
						? "You need workspace edit access to add connections."
						: undefined
				}
				error={error}
				onRetry={
					refused
						? undefined
						: () => Promise.all([inventory.refetch(), sources.refetch()])
				}
				retrying={inventory.isFetching || sources.isFetching}
			/>
		);
	}
	const ids = new Set(request.connections);
	const added = (sources.data?.items ?? [])
		.filter(
			(source) =>
				source.status === "active" &&
				source.resourceType === "account" &&
				ids.has(source.providerResourceId),
		)
		.map((source) => ({ id: source.providerResourceId, name: source.name }));
	return (
		<ConnectionLinkCard
			connections={(inventory.data ?? []).filter((connection) =>
				ids.has(connection.id),
			)}
			reason={request.reason}
			logos={new Map(providers.data?.data.map((p) => [p.appId, p.logoUrl]))}
			refresh={() => void inventory.refetch()}
			added={added}
			onAdd={async (connections) => {
				const result = await osApi.osWorkspaces.resources.linkConnections({
					workspaceId,
					connections,
				});
				await queryClient.invalidateQueries({
					queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
				});
				return result;
			}}
		/>
	);
}
