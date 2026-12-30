import { AppLogo } from "@/components/app-logo";
import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
import { useCanManageApps } from "@/lib/app-permissions";
import { appGatewayMembershipQueryOptions } from "@/lib/query-options/apps";
import { osQueryKeys } from "@/lib/os-query-options";
import { osApi } from "@/lib/api";
import { useMutation, useQueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";
import { startOauthConnect } from "@/lib/connections-actions";
import {
	useCanManageConnections,
	useCanManagePersonalConnections,
} from "@/lib/connections-permissions";
import {
	connectionProvidersQueryOptions,
	connectionsOverviewQueryOptions,
} from "@/lib/query-options/connections";
import { errorMessage } from "@/lib/orpc-error";
import type { ChatConnectionRequest } from "@/lib/workspace-chat-state";

// Making tools discoverable is separate from signing in or granting account access.
function EnableApp({ appId, name }: { appId: string; name: string }) {
	const client = useQueryClient();
	const membership = useQuery(appGatewayMembershipQueryOptions(appId));
	const enable = useMutation({
		mutationFn: () => osApi.apps.setGatewayMembership({ appId, enabled: true }),
		onSuccess: () => client.invalidateQueries({ queryKey: osQueryKeys.apps() }),
	});
	const state = membership.data;
	if (
		!state?.gateway ||
		state.gateway.id === appId ||
		state.enabled ||
		state.unavailableReason ||
		membership.isError
	)
		return null;
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Text role="caption" tone="secondary">
				Make {name} tools available in your organization’s chat and connected AI
				clients. Account permissions still apply.
			</Text>
			<Button
				size="sm"
				disabled={enable.isPending}
				onClick={() => enable.mutate()}
			>
				Enable {name} for agents
			</Button>
			{enable.isError ? (
				<span role="alert">Could not enable {name}. Try again.</span>
			) : null}
		</div>
	);
}

/**
 * Where a missing account is connected: a person's own accounts, or the
 * organization's connections. `connect` opens that service's connect step.
 */
function connectionRequestHref(
	request: Pick<
		ChatConnectionRequest,
		"providerId" | "connectionScope" | "connectionInstanceId"
	>,
): string {
	return buildConnectionSetupUrl({
		providerId: request.providerId,
		scope: request.connectionScope === "personal" ? "user" : "tenant",
		connectionInstanceId: request.connectionInstanceId,
	});
}

/**
 * The agent's ask for an account a workspace source needs. The source is
 * named beside the title. When the person can connect it here, consent opens
 * beside the chat and the card updates when the exact account is confirmed.
 */
export function ConnectionRequestCard({
	request,
	onResumeRead,
}: {
	request: ChatConnectionRequest;
	onResumeRead?: () => boolean;
}) {
	const personal = request.connectionScope === "personal";
	const scope = personal ? "user" : "tenant";
	const verb = request.reconnect ? "Reconnect" : "Connect";
	const canManageApps = useCanManageApps();
	const canManagePersonal = useCanManagePersonalConnections();
	const canManageShared = useCanManageConnections();
	const canManage = personal ? canManagePersonal : canManageShared;
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		enabled: canManage,
	});
	const provider = providers.data?.data.find(
		(item) => item.appId === request.providerId,
	);
	const canConnect =
		canManage &&
		provider?.enabled &&
		provider?.connectionType === "oauth" &&
		provider.registrationMode !== "invalid" &&
		provider.supportedScopes.includes(scope);
	const [opening, setOpening] = useState(false);
	const [popupCompleted, setPopupCompleted] = useState(false);
	const [failure, setFailure] = useState<string>();
	const [verifySince, setVerifySince] = useState(0);
	const handled = useRef(false);
	const [resumed, setResumed] = useState(false);
	const resumeRead =
		request.resumeRead &&
		request.reconnect &&
		personal &&
		request.connectionInstanceId;
	const connect = async () => {
		setOpening(true);
		setFailure(undefined);
		try {
			const result = await startOauthConnect({
				appId: request.providerId,
				effectiveScope: scope,
				connectionInstanceId: request.connectionInstanceId,
				registrationMode: provider?.registrationMode,
			});
			if (result === "redirect") return;
			if (result === "external" || resumeRead) setVerifySince(Date.now());
			else setPopupCompleted(true);
		} catch (error) {
			setFailure(errorMessage(error, "Could not open the connection window."));
		} finally {
			setOpening(false);
		}
	};
	// The Desktop handoff has no window.opener. Confirm the exact account
	// from a fresh inventory read when the OS window regains focus.
	const checkExisting = canManage && !request.reconnect;
	const inventory = useQuery({
		...connectionsOverviewQueryOptions({
			scope: personal ? "personal" : "organization",
			providerId: request.providerId,
		}),
		enabled:
			checkExisting || verifySince > 0 || (popupCompleted && canManageApps),
		staleTime: 0,
		refetchOnWindowFocus: "always",
	});
	const account = inventory.data?.rows.find(
		(row) =>
			row.provider.appId === request.providerId &&
			(row.connectionInstanceId ?? null) ===
				(request.connectionInstanceId ?? null) &&
			row.connection?.status === "connected" &&
			row.connection.tokenScope === scope,
	);
	const connected =
		popupCompleted ||
		((checkExisting || verifySince > 0) &&
			!inventory.isFetching &&
			inventory.isSuccess &&
			inventory.dataUpdatedAt >= verifySince &&
			!!account);
	const direct =
		canManageApps &&
		connected &&
		account?.referencesComplete &&
		inventory.isSuccess &&
		!inventory.isFetching
			? account.references.filter(
					(ref) =>
						ref.source === "app" &&
						(!ref.accountScopes ||
							ref.accountScopes.includes(scope) ||
							ref.accountScopes.includes("hybrid")),
				)
			: [];
	const app = direct.length === 1 ? direct[0] : undefined;
	useEffect(() => {
		if (!connected || !resumeRead || handled.current || !onResumeRead) return;
		handled.current = true;
		setResumed(onResumeRead());
	}, [connected, resumeRead, onResumeRead]);
	return (
		<ChatCard
			data-testid="workspace-chat-connect"
			className="[&_.workspace-chat-card-head]:flex-wrap [&_.workspace-chat-card-title]:min-w-28"
			data-scope={request.connectionScope}
			icon={
				<AppLogo
					id={request.providerId}
					name={request.service}
					providerLogoUrl={provider?.logoUrl}
					size="sm"
					decorative
				/>
			}
			title={request.service}
			meta={[
				personal
					? "Personal account"
					: canManage
						? "Shared organization account"
						: "An organization admin must connect this account",
				request.resourceName !== request.service ? request.resourceName : null,
			]
				.filter(Boolean)
				.join(" · ")}
			status={
				connected ? (
					<Badge variant="success" aria-live="polite">
						Connected
					</Badge>
				) : checkExisting && inventory.isFetching && !opening ? (
					<span role="status">Checking account…</span>
				) : canConnect ? (
					<Button size="sm" disabled={opening} onClick={connect}>
						{opening ? "Waiting for sign-in…" : `${verb} account`}
					</Button>
				) : !canManage || !providers.isPending ? (
					<Button
						size="sm"
						render={<a href={connectionRequestHref(request)} />}
						data-testid="workspace-chat-connect-link"
					>
						Open connections
					</Button>
				) : null
			}
		>
			{app ? (
				<EnableApp
					key={app.appId}
					appId={app.appId}
					name={app.appName || app.appSlug}
				/>
			) : null}
			{resumeRead && onResumeRead && !connected ? (
				<Text role="caption" tone="secondary">
					After you reconnect, chat will retry the read only.
				</Text>
			) : null}
			{!connected &&
			request.reason &&
			request.resourceName !== request.service ? (
				<Text role="body">{request.reason}</Text>
			) : null}
			{connected && resumed ? (
				<Text role="caption" tone="secondary">
					Requested the read again.
				</Text>
			) : null}
			{!connected && verifySince ? (
				<Text role="caption" tone="secondary">
					Return here after signing in through your browser.
				</Text>
			) : null}
			{failure ? (
				<Text role="body">
					<span role="alert">{failure}</span>
				</Text>
			) : null}
		</ChatCard>
	);
}
