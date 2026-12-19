import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import type { ConnectionFlow } from "@/lib/connections-flow";
import { CONNECTION_COMPLETE_MESSAGE } from "@/lib/connections-messages";
import { osQueryKeys } from "@/lib/os-query-options";

/**
 * Listen for the OAuth popup's completion message and refresh the domain.
 * Strictly same-origin: any other source is ignored.
 */
export function useConnectionCompleteListener(
	onComplete?: (
		account: Pick<
			ConnectionFlow,
			"appId" | "effectiveScope" | "connectionInstanceId"
		>,
	) => void,
): void {
	const queryClient = useQueryClient();
	useEffect(() => {
		const handler = (event: MessageEvent) => {
			if (event.origin !== window.location.origin) return;
			if (event.data?.type === CONNECTION_COMPLETE_MESSAGE) {
				void queryClient.invalidateQueries({
					queryKey: osQueryKeys.connections(),
				});
				const { appId, effectiveScope, connectionInstanceId } = event.data;
				if (
					typeof appId === "string" &&
					(effectiveScope === "user" || effectiveScope === "tenant") &&
					(connectionInstanceId === undefined ||
						typeof connectionInstanceId === "string")
				)
					onComplete?.({ appId, effectiveScope, connectionInstanceId });
			}
		};
		window.addEventListener("message", handler);
		return () => window.removeEventListener("message", handler);
	}, [queryClient, onComplete]);
}

/**
 * Disconnect a credential and refresh the domain. Success raises a toast;
 * errors stay in the mutation for the surface to render.
 */
export function useDisconnectConnection(handlers?: { onSuccess?: () => void }) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (params: {
			appId: string;
			providerName: string;
			tokenScope: "tenant" | "user";
			connectionInstanceId?: string;
		}) =>
			osApi.connections.disconnectProvider({
				appId: params.appId,
				tokenScope: params.tokenScope,
				...(params.connectionInstanceId
					? { connectionInstanceId: params.connectionInstanceId }
					: {}),
			}),
		onSuccess: (_result, params) => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
			toast.success(`${params.providerName} disconnected`);
			handlers?.onSuccess?.();
		},
	});
}
