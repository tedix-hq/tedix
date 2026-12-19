import { absoluteTime, formatDateTime } from "@/lib/time";
import { LoadingArea } from "@/components/loading-area";
import { ArrowClockwise, CaretRight } from "@phosphor-icons/react";
import {
	Collapsible,
	CollapsibleTrigger,
	CollapsibleContent,
} from "@/components/kumo/collapsible";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { osApi } from "@/lib/api";
import { allMyOrganizationsQueryOptions } from "./query-options";
import { AccountFrame } from "./account-frame";
import { LoadError, Alert, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { useOsIdentity } from "@/lib/use-os-identity";
import { resolveOsTenant } from "@/shared/os-tenant";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { toast } from "@/components/kumo/toast";
import { ConsentPermissionGroups } from "./consent-permission-groups";
import { normalizeConsentPermissions } from "@/shared/consent-permissions";

type McpAuthorization = Awaited<
	ReturnType<typeof osApi.organizations.listMcpAuthorizations>
>["items"][number];
type McpSignIn = Awaited<
	ReturnType<typeof osApi.organizations.listMcpSignIns>
>["items"][number];

const accountQuery = createTanstackQueryUtils(osApi);
const PAGE_SIZE = 20;
const SIGN_INS_PAGE_SIZE = 100;

function signInDeviceLabel(device: string | null) {
	switch (device) {
		case "app":
			return "App";
		case "browser":
			return "Browser";
		default:
			return "Device not reported";
	}
}

function formatSignInDate(value: string | null) {
	if (!value) return "Never";
	const date = new Date(value);
	return Number.isNaN(date.getTime())
		? value
		: formatDateTime(date, {
				year: "numeric",
				month: "short",
				day: "numeric",
			});
}

function organizationList(
	ids: readonly string[],
	organizationNames: Record<string, string>,
) {
	return ids.map((id) => organizationNames[id] ?? id).join(", ") || "None";
}

function signInClientName(item: McpSignIn) {
	return item.clientName ?? "Unnamed agent";
}

function authorizationClientName(item: McpAuthorization) {
	return item.clientName ?? "Unnamed application";
}

function Disclosure({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<Collapsible>
			<CollapsibleTrigger className="group/disclosure">
				<CaretRight
					size={14}
					aria-hidden
					className="shrink-0 transition-transform group-data-[panel-open]/disclosure:rotate-90 motion-reduce:transition-none"
				/>
				{label}
			</CollapsibleTrigger>
			<CollapsibleContent keepMounted>
				<div className="grid gap-1 pt-2">{children}</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

export function McpSignInCard({
	item,
	onRevoke,
	pending,
	organizationNames = {},
}: {
	item: McpSignIn;
	onRevoke: () => void;
	pending: boolean;
	organizationNames?: Record<string, string>;
}) {
	return (
		<div className="grid gap-2">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="grid min-w-0 gap-0.5">
					<Text weight="medium">{signInClientName(item)}</Text>
					<Text role="caption" tone="secondary">
						{signInDeviceLabel(item.device)} ·{" "}
						{item.serverSlug ?? item.mcpServerId} · Last used{" "}
						{formatSignInDate(item.lastUsedAt)}
					</Text>
				</div>
				<Button
					size="sm"
					variant="secondary"
					disabled={pending}
					aria-label={`End this ${signInClientName(item)} sign-in`}
					onClick={onRevoke}
				>
					End this sign-in
				</Button>
			</div>
			<Text role="caption" tone="secondary">
				Organizations:{" "}
				{organizationList(item.selectedTenantIds, organizationNames)} · Signed
				in {formatSignInDate(item.createdAt)}
			</Text>
			<Disclosure label="Sign-in details">
				<Text role="caption" className="break-all">
					Application ID: {item.clientId}
				</Text>
				<Text role="caption" className="break-all">
					MCP resource: {item.mcpServerId}
				</Text>
			</Disclosure>
		</div>
	);
}
function authorizationStatus(item: McpAuthorization): string {
	if (item.status === "revoked") return "Access disabled";
	switch (item.providerStatus) {
		case "present":
			return "Permission recorded";
		case "missing":
			return "Reconnect needed";
		default:
			return "Connection not verified";
	}
}
function authorizationBadgeVariant(item: McpAuthorization) {
	if (item.status === "revoked") return "secondary" as const;
	if (item.providerStatus === "present") return "success" as const;
	if (item.providerStatus === "missing") return "warning" as const;
	return "outline" as const;
}
function McpAuthorizationCard({
	item,
	onDisable,
	pending,
	organizationNames = {},
}: {
	item: McpAuthorization;
	onDisable: () => void;
	pending: boolean;
	organizationNames?: Record<string, string>;
}) {
	return (
		<div className="grid gap-2">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<Text weight="medium">{authorizationClientName(item)}</Text>
					<Badge variant={authorizationBadgeVariant(item)}>
						{authorizationStatus(item)}
					</Badge>
				</div>
				{item.status === "active" ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={pending}
						aria-label={`Disable Tedix access for ${authorizationClientName(item)}`}
						onClick={onDisable}
					>
						Disable Tedix access
					</Button>
				) : null}
			</div>
			<Text role="caption" tone="secondary">
				Organizations:{" "}
				{organizationList(item.selectedTenantIds, organizationNames)}
			</Text>
			<ConsentPermissionGroups
				expandHighRisk={false}
				permissions={normalizeConsentPermissions(
					item.approvedScopes.map((name) => ({ name })),
				)}
			/>
			<Disclosure label="Connection details">
				<Text role="caption" className="break-all">
					Application ID: {item.clientId}
				</Text>
				<Text role="caption" className="break-all">
					MCP resource: {item.mcpServerId}
				</Text>
				<Text role="caption">
					Updated:{" "}
					<time dateTime={item.updatedAt}>{absoluteTime(item.updatedAt)}</time>
				</Text>
				<Text role="caption" tone="secondary">
					{item.status === "revoked"
						? "Tedix access is off. The sign-in provider may still store this connection."
						: "A recorded permission does not confirm that the application is currently connected."}
				</Text>
			</Disclosure>
		</div>
	);
}
export function McpAuthorizationsPage() {
	const identity = useOsIdentity();
	const localEvaluation =
		resolveOsTenant(window.location.hostname).kind === "local";
	const [offset, setOffset] = useState(0);
	const [signInsOffset, setSignInsOffset] = useState(0);
	const [disableTarget, setDisableTarget] = useState<McpAuthorization | null>(
		null,
	);
	const [disableOpen, setDisableOpen] = useState(false);
	const [revokeTarget, setRevokeTarget] = useState<McpSignIn | null>(null);
	const [revokeOpen, setRevokeOpen] = useState(false);
	const queryClient = useQueryClient();
	const options = accountQuery.organizations.listMcpAuthorizations.queryOptions(
		{ input: { limit: PAGE_SIZE, offset } },
	);
	const query = useQuery(options);
	const organizations = useQuery(allMyOrganizationsQueryOptions());
	const organizationNames = Object.fromEntries(
		(organizations.data?.data ?? [])
			.filter((org) => org.descopeTenantId)
			.map((org) => [org.descopeTenantId!, org.organizationName]),
	);
	const disable = useMutation({
		mutationFn: (item: McpAuthorization) =>
			osApi.organizations.disableMcpAuthorization({
				mcpServerId: item.mcpServerId,
				clientId: item.clientId,
				expectedRevision: item.revision,
			}),
		onSuccess: async (_result, item) => {
			setDisableOpen(false);
			toast.success(
				`Tedix access disabled for ${authorizationClientName(item)}`,
			);
			await queryClient.invalidateQueries({
				queryKey: accountQuery.organizations.listMcpAuthorizations.key(),
			});
		},
	});
	const signInsQuery = useQuery(
		accountQuery.organizations.listMcpSignIns.queryOptions({
			input: { limit: SIGN_INS_PAGE_SIZE, offset: signInsOffset },
		}),
	);
	const revokeSignIn = useMutation({
		mutationFn: (item: McpSignIn) =>
			osApi.organizations.revokeMcpSignIn({
				mcpServerId: item.mcpServerId,
				clientId: item.clientId,
				revision: item.revision,
			}),
		onSuccess: async (_result, item) => {
			setRevokeOpen(false);
			toast.success(`Ended the ${signInClientName(item)} sign-in`);
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: accountQuery.organizations.listMcpSignIns.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: accountQuery.organizations.listMcpAuthorizations.key(),
				}),
			]);
		},
	});
	const emptyPage = query.data?.items.length === 0;
	const shouldStepBack =
		offset > 0 && emptyPage && query.isSuccess && query.fetchStatus === "idle";
	useEffect(() => {
		if (shouldStepBack) setOffset(offset - PAGE_SIZE);
	}, [offset, shouldStepBack]);

	return (
		<AccountFrame
			activePath="/account/authorizations"
			email={identity.email}
			signOut={!localEvaluation}
			title="Connected applications"
			description="Apps such as ChatGPT and the Tedix CLI that you allowed to use Tedix for you. Reconnect in the app to change what it can do; for the CLI, run tedix login."
			actions={
				<Button
					size="sm"
					variant="secondary"
					icon={<ArrowClockwise size={15} aria-hidden="true" />}
					loading={query.isFetching || signInsQuery.isFetching}
					onClick={() => {
						void query.refetch();
						void signInsQuery.refetch();
					}}
				>
					Refresh
				</Button>
			}
		>
			<SettingsSection
				heading="Applications"
				headingId="connected-applications"
				description="Disabling an app blocks its access through Tedix. It does not delete sign-in details the app keeps elsewhere."
			>
				{query.isPending ? <LoadingArea label="Loading applications" /> : null}
				{query.isError ? (
					<LoadError
						title="Could not load your applications"
						error={query.error}
						onRetry={() => void query.refetch()}
						retrying={query.isFetching}
					/>
				) : null}
				{offset === 0 && emptyPage ? (
					<Text tone="secondary">No app has asked for access yet.</Text>
				) : null}
				{query.data?.items.length ? (
					<Collection
						aria-label="Applications"
						className="[&>li]:px-4 [&>li]:py-3"
					>
						{query.data.items.map((item) => (
							<li key={`${item.mcpServerId}:${item.clientId}`}>
								<McpAuthorizationCard
									item={item}
									organizationNames={organizationNames}
									pending={disable.isPending}
									onDisable={() => {
										disable.reset();
										setDisableTarget(item);
										setDisableOpen(true);
									}}
								/>
							</li>
						))}
					</Collection>
				) : null}
				{offset > 0 || query.data?.hasMore ? (
					<div className="flex gap-2">
						<Button
							size="sm"
							variant="secondary"
							disabled={offset === 0}
							onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
						>
							Previous
						</Button>
						<Button
							size="sm"
							variant="secondary"
							disabled={!query.data?.hasMore}
							onClick={() => setOffset(offset + PAGE_SIZE)}
						>
							Next
						</Button>
					</div>
				) : null}
			</SettingsSection>
			<SettingsSection
				heading="Agent sign-ins"
				headingId="agent-sign-ins"
				description="Each sign-in is one installed agent. Ending one stops only that installation. Sign-ins unused for about 90 days end on their own."
			>
				{signInsQuery.data?.capWarning ? (
					<Alert variant="warning">
						<AlertTitle>
							One agent has many sign-ins. End the ones you no longer use.
						</AlertTitle>
					</Alert>
				) : null}
				{signInsQuery.isPending ? (
					<LoadingArea label="Loading sign-ins" />
				) : null}
				{signInsQuery.isError ? (
					<LoadError
						title="Could not load your sign-ins"
						error={signInsQuery.error}
						onRetry={() => void signInsQuery.refetch()}
						retrying={signInsQuery.isFetching}
					/>
				) : null}
				{signInsQuery.data?.items.length === 0 ? (
					<Text tone="secondary">
						{signInsOffset === 0
							? "No sign-ins yet."
							: "No sign-ins on this page."}
					</Text>
				) : null}
				{signInsQuery.data?.items.length ? (
					<Collection
						aria-label="Agent sign-ins"
						className="[&>li]:px-4 [&>li]:py-3"
					>
						{signInsQuery.data.items.map((item) => (
							<li key={`${item.mcpServerId}:${item.clientId}:${item.revision}`}>
								<McpSignInCard
									item={item}
									organizationNames={organizationNames}
									pending={revokeSignIn.isPending}
									onRevoke={() => {
										revokeSignIn.reset();
										setRevokeTarget(item);
										setRevokeOpen(true);
									}}
								/>
							</li>
						))}
					</Collection>
				) : null}
				{signInsOffset > 0 || signInsQuery.data?.hasMore ? (
					<nav aria-label="Agent sign-in pages" className="flex gap-2">
						<Button
							size="sm"
							variant="secondary"
							disabled={signInsOffset === 0}
							onClick={() =>
								setSignInsOffset(signInsOffset - SIGN_INS_PAGE_SIZE)
							}
						>
							Previous
						</Button>
						<Button
							size="sm"
							variant="secondary"
							disabled={!signInsQuery.data?.hasMore}
							onClick={() =>
								setSignInsOffset(signInsOffset + SIGN_INS_PAGE_SIZE)
							}
						>
							Next
						</Button>
					</nav>
				) : null}
			</SettingsSection>
			<ConfirmDialog
				open={disableOpen}
				onOpenChange={setDisableOpen}
				title={`Disable Tedix access for ${disableTarget ? authorizationClientName(disableTarget) : "this application"}?`}
				description={`${disableTarget ? authorizationClientName(disableTarget) : "This application"} can no longer use Tedix for you in any organization. To use it again, reconnect from the app. Sign-in details the app keeps elsewhere are not deleted.`}
				confirmLabel="Disable access"
				pendingLabel="Disabling…"
				retryLabel="Try again"
				destructive
				isPending={disable.isPending}
				error={disable.error}
				onConfirm={() => disableTarget && disable.mutate(disableTarget)}
			/>
			<ConfirmDialog
				open={revokeOpen}
				onOpenChange={setRevokeOpen}
				title={`End this ${revokeTarget ? signInClientName(revokeTarget) : "agent"} sign-in?`}
				description={`This installation of ${revokeTarget ? signInClientName(revokeTarget) : "the agent"} can no longer use Tedix until you sign in from it again. Your other sign-ins keep working.`}
				confirmLabel="End sign-in"
				pendingLabel="Ending…"
				retryLabel="Try again"
				destructive
				isPending={revokeSignIn.isPending}
				error={revokeSignIn.error}
				onConfirm={() => revokeTarget && revokeSignIn.mutate(revokeTarget)}
			/>
		</AccountFrame>
	);
}
