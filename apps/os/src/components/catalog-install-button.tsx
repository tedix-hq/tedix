import { DownloadSimple } from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import {
	accountsAppUses,
	accountToConnect,
	appConnectHref,
} from "@/components/apps-page-model";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Link as KumoLink } from "@/components/kumo/link";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { installedAppConnectionsQueryOptions } from "@/lib/query-options/connections";

export function CatalogInstallButton({
	appId,
	name,
	requiresSignIn,
}: {
	appId: string;
	requiresSignIn: boolean;
	name: string;
}) {
	const queryClient = useQueryClient();
	const [reviewOpen, setReviewOpen] = useState(false);
	const mutation = useMutation({
		mutationFn: () =>
			osApi.catalog.installFromCatalog({
				catalogAppId: appId,
				visibility: "private",
			}),
		onSuccess: () => {
			setReviewOpen(false);
			toast.success(`Added ${name}`);
		},
		onError: (error) =>
			toast.error(errorMessage(error, `Could not add ${name}`)),
		onSettled: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.catalog() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.connections() }),
			]);
		},
	});
	const addedId = mutation.data?.app.id;
	const personal = useInfiniteQuery({
		...installedAppConnectionsQueryOptions("personal"),
		enabled: Boolean(addedId),
	});
	const shared = useInfiniteQuery({
		...installedAppConnectionsQueryOptions("organization"),
		enabled: Boolean(addedId),
	});
	const accounts = [personal, shared]
		.flatMap((query) => query.data?.pages.flatMap((page) => page.rows) ?? [])
		.filter((row) => row.references.some((use) => use.appId === addedId));
	const account =
		addedId && accountToConnect(accountsAppUses(accounts, { id: addedId }));
	return (
		<>
			{mutation.isSuccess && account ? (
				<Button
					size="sm"
					role="link"
					render={<KumoLink variant="plain" href={appConnectHref(account)} />}
				>
					Connect your account
				</Button>
			) : mutation.isSuccess ? (
				<Button variant="outline" render={<KumoLink href="/apps" />}>
					Open installed apps
				</Button>
			) : (
				<Button
					size="sm"
					className="gap-1.5"
					disabled={mutation.isPending}
					onClick={() => setReviewOpen(true)}
				>
					<DownloadSimple className="size-3.5" />
					{mutation.isPending ? "Adding…" : "Add app"}
				</Button>
			)}
			<ConfirmDialog
				open={reviewOpen}
				onOpenChange={setReviewOpen}
				title={`Add ${name} for your organization?`}
				description={
					requiresSignIn
						? "You’ll need to sign in to use some tools in this app."
						: "You can review its tools in Installed apps after adding it."
				}
				confirmLabel="Add app"
				pendingLabel="Adding…"
				isPending={mutation.isPending}
				error={
					mutation.isError
						? errorMessage(mutation.error, `Could not add ${name}`)
						: undefined
				}
				onConfirm={() => mutation.mutate()}
			/>
		</>
	);
}
