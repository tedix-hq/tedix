import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "@/components/kumo/toast";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import { TypedConfirmDialog } from "@/components/typed-confirm-dialog";
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { osQueryKeys } from "@/lib/os-query-options";

// =============================================================================
// DANGER ZONE
// =============================================================================

export function DangerZone({
	appId,
	appName,
	canManage,
}: {
	appId: string;
	appName: string;
	canManage: boolean;
}) {
	const [open, setOpen] = useState(false);
	const navigate = useNavigate();
	const queryClient = useQueryClient();

	const deleteMutation = useMutation({
		mutationFn: () => osApi.apps.delete({ appId }),
		onSuccess: () => {
			toast.success("App deleted");
			// The deleted app is gone from the list and detail entries alike.
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
			navigate({ to: "/apps" });
		},
	});

	return (
		<Card id="app-danger-zone" tabIndex={-1}>
			<CardHeader>
				<CardTitle className="text-kumo-danger">Delete app</CardTitle>
			</CardHeader>
			<CardContent>
				<Text as="p" role="body" tone="secondary" className="mb-4">
					Permanently delete this app and all associated data (tools, adapters,
					content, analytics).
				</Text>
				<Button
					variant="destructive"
					size="sm"
					disabled={!canManage}
					title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
					onClick={() => setOpen(true)}
				>
					Delete app
				</Button>
				<TypedConfirmDialog
					open={open}
					onOpenChange={(nextOpen) => {
						if (!nextOpen) deleteMutation.reset();
						setOpen(nextOpen);
					}}
					title={`Delete ${appName}?`}
					description="This action cannot be undone. Type the app name to confirm."
					expectedName={appName}
					nameLabel="App name"
					confirmLabel="Delete forever"
					pendingLabel="Deleting…"
					destructive
					isPending={deleteMutation.isPending}
					error={deleteMutation.error}
					onConfirm={() => deleteMutation.mutate()}
				/>
			</CardContent>
		</Card>
	);
}
