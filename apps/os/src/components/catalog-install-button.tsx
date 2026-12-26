import { DownloadSimple } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Link as KumoLink } from "@/components/kumo/link";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";

export function CatalogInstallButton({
	appId,
	name,
}: {
	appId: string;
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
			]);
		},
	});
	return (
		<>
			{mutation.isSuccess ? (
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
				description="You can connect the account it should use next."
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
