import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { useWorkApps } from "@/lib/use-work-apps";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

/**
 * Offers the default Activity and Decisions apps when the workspace lacks
 * them. Shows nothing while the installed apps load or when both exist.
 */
export function WorkDefaultsStarter({ onClose }: { onClose?: () => void }) {
	const queryClient = useQueryClient();
	const work = useWorkApps();
	const install = useMutation({
		...osQuery.osWorkspaces.gadgets.installWorkDefaults.mutationOptions(),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.workApps() });
			toast.success("Added Activity and Decisions");
			onClose?.();
		},
	});
	if (work.pending || work.failed) return null;
	const roles = new Set(work.apps.map((app) => app.role));
	if (roles.has("feed") && roles.has("deck")) return null;
	return (
		<div className="grid gap-2">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<Text>
					Add the Activity feed and the Decisions deck so this workspace shows
					what happened and what needs a decision.
				</Text>
				<Button disabled={install.isPending} onClick={() => install.mutate({})}>
					Add Activity and Decisions
				</Button>
			</div>
			{install.isError && (
				<Alert variant="destructive">
					<AlertTitle>Apps not added</AlertTitle>
					<AlertDescription>{errorMessage(install.error)}</AlertDescription>
				</Alert>
			)}
		</div>
	);
}
