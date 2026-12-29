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
import { copyText } from "@/hooks/use-copy-text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { installedAppConnectionsQueryOptions } from "@/lib/query-options/connections";
import type { AddedCatalogApps } from "@/lib/use-added-catalog-apps";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export async function copyCatalogAppLink() {
	if (await copyText(window.location.href)) toast.success("Link copied");
	else toast.warning("The clipboard is unavailable");
}

export function catalogSetupHint(authTypes: readonly string[] | null): string {
	const methods = new Set(authTypes?.map((type) => type.toUpperCase()));
	const oauth = methods.has("OAUTH");
	const key = methods.has("API_KEY");
	if (oauth || key) {
		const action =
			oauth && key
				? "sign in or provide an API key"
				: oauth
					? "sign in"
					: "provide an API key";
		return methods.has("NONE")
			? `Some features may ask you to ${action}.`
			: `After adding this app, you’ll need to ${action} to use it.`;
	}
	if (methods.size === 1 && methods.has("NONE"))
		return "You can use this app without signing in.";
	return "You can review its tools and account requirements in Installed apps.";
}

export function CatalogInstallButton({
	appId,
	name,
	authTypes,
	added,
}: {
	appId: string;
	authTypes: readonly string[] | null;
	name: string;
	added: AddedCatalogApps;
}) {
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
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
	const addedId = mutation.data?.app.id ?? added.byCatalogId.get(appId);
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
	if (!addedId && (added.isPending || context.isPending)) return null;
	if (
		!addedId &&
		!context.data?.authority.permissions.includes("apps:create")
	) {
		return (
			<div className="flex flex-wrap items-center gap-2 text-sm">
				<span>Ask an owner or admin to add this app.</span>
				<Button variant="outline" onClick={copyCatalogAppLink}>
					Copy app link
				</Button>
			</div>
		);
	}
	return (
		<>
			{addedId && account ? (
				<Button
					role="link"
					render={<KumoLink variant="plain" href={appConnectHref(account)} />}
				>
					Connect your account
				</Button>
			) : addedId ? (
				<Button
					variant="outline"
					render={<KumoLink href={`/apps/${addedId}`} />}
				>
					Open app
				</Button>
			) : (
				<Button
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
				description={catalogSetupHint(authTypes)}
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
