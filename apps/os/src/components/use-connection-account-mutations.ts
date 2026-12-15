import { useMutation, useQueryClient } from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

export function useConnectionAccountMutations({
	scope,
	setActionError,
	onAccountRenamed,
	onApiKeySaved,
}: {
	scope: "organization" | "personal";
	setActionError: (message: string | null) => void;
	onAccountRenamed: () => void;
	onApiKeySaved: () => void;
}) {
	const queryClient = useQueryClient();
	const accountMutation = useMutation({
		mutationFn: async (input: { id: string; label: string }) => {
			await osApi.connections.renameConnectionInstance({
				id: input.id,
				label: input.label.trim(),
				scope: scope === "organization" ? "tenant" : "user",
			});
		},
		onSuccess: () => {
			onAccountRenamed();
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) =>
			setActionError(errorMessage(error, "Could not save personal account")),
	});
	const bindMutation = useMutation({
		mutationFn: (input: {
			appId: string;
			providerId: string;
			connectionInstanceId: string;
		}) =>
			osApi.connections.bindConnectionInstance({
				...input,
				scope: scope === "organization" ? "tenant" : "user",
			}),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) =>
			setActionError(errorMessage(error, "Could not bind personal account")),
	});
	const accessCheckMutation = useMutation({
		mutationFn: (input: {
			id: string;
			checkEachPersonsAccess: boolean | null;
		}) => osApi.connections.setConnectionAccessCheck(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) =>
			setActionError(errorMessage(error, "Could not change the access check")),
	});
	const accountModeMutation = useMutation({
		mutationFn: (input: {
			appId: string;
			accountMode: "single" | "multiple";
		}) => osApi.connections.setProviderAccountMode(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) =>
			setActionError(errorMessage(error, "Could not change account policy")),
	});
	const storeApiKeyMutation = useMutation({
		mutationFn: (input: {
			providerId: string;
			apiKey?: string;
			credentialFields?: Record<string, string>;
			tokenScope: "tenant" | "user";
		}) => osApi.connections.storeApiKey(input),
		onSuccess: () => {
			onApiKeySaved();
			setActionError(null);
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) => {
			setActionError(errorMessage(error, "Failed to save credential"));
		},
	});
	return {
		accountMutation,
		bindMutation,
		accessCheckMutation,
		accountModeMutation,
		storeApiKeyMutation,
	};
}
