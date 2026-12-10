import { Plugs } from "@phosphor-icons/react";
import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";
import type { ChatConnectionRequest } from "@/lib/workspace-chat-state";

/**
 * Where a missing account is connected: a person's own accounts, or the
 * organization's connections. `connect` opens that service's connect step.
 */
export function connectionRequestHref(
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
 * named beside the title, the agent's reason sits under it, and one action
 * leads to the page where that account is connected.
 */
export function ConnectionRequestCard({
	request,
}: {
	request: ChatConnectionRequest;
}) {
	const personal = request.connectionScope === "personal";
	const verb = request.reconnect ? "Reconnect" : "Connect";
	return (
		<ChatCard
			data-testid="workspace-chat-connect"
			data-scope={request.connectionScope}
			icon={<Plugs />}
			title={`${verb} ${request.service}`}
			status={<Badge variant="secondary">{request.resourceName}</Badge>}
			actions={
				<Button
					size="sm"
					render={<a href={connectionRequestHref(request)} />}
					data-testid="workspace-chat-connect-link"
				>
					{personal ? `${verb} account` : "Open connections"}
				</Button>
			}
		>
			{request.reason ? <Text role="body">{request.reason}</Text> : null}
			<Text role="caption" tone="secondary">
				{personal
					? `${request.resourceName} is read through each person's own ${request.service} account. ${verb} yours to use it here.`
					: `${request.resourceName} uses a ${request.service} account your organization shares. An organization admin ${request.reconnect ? "can reconnect" : "connects"} it.`}
			</Text>
		</ChatCard>
	);
}
