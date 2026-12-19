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
	disabled,
	reason,
}: {
	appId: string;
	name: string;
	disabled: boolean;
	reason: string;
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
			toast.success(
				`Installed ${name} for this organization. Review account setup in Installed apps.`,
			);
		},
		onError: (error) =>
			toast.error(errorMessage(error, `Could not install ${name}`)),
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
					Manage installed apps
				</Button>
			) : (
				<Button
					size="sm"
					className="gap-1.5"
					disabled={disabled || mutation.isPending}
					title={disabled ? reason : undefined}
					onClick={() => setReviewOpen(true)}
				>
					<DownloadSimple className="size-3.5" />
					{mutation.isPending
						? "Installing…"
						: disabled
							? "Not installable"
							: "Review installation"}
				</Button>
			)}
			<ConfirmDialog
				open={reviewOpen}
				onOpenChange={setReviewOpen}
				title={`Install ${name} for this organization?`}
				description="This adds the app for your organization. After installing, connect the accounts it needs and choose who can use its tools. Set up any automations separately."
				confirmLabel="Install for organization"
				pendingLabel="Installing…"
				isPending={mutation.isPending}
				confirmDisabled={disabled}
				error={
					mutation.isError
						? errorMessage(mutation.error, `Could not install ${name}`)
						: undefined
				}
				onConfirm={() => mutation.mutate()}
			/>
		</>
	);
}
