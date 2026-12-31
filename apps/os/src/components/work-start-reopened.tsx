import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { germanCopy } from "@/shared/os-copy-de";

/** The one step that lets a reopened tedi or agent task run again. */
export function StartReopenedTask({ item }: { item: WorkItem }) {
	const client = useQueryClient();
	const start = useMutation({
		mutationFn: () =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				laneDispatch: { state: "ready" },
			}),
		onSuccess: () =>
			client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
		onError: (error) =>
			toast.error(
				germanCopy("The task is still waiting", "Die Aufgabe wartet weiterhin"),
				{
					description: errorMessage(
						error,
						germanCopy(
							"Reload the task and try again.",
							"Lade die Aufgabe neu und versuche es erneut.",
						),
					),
				},
			),
	});
	return (
		<Button disabled={start.isPending} onClick={() => start.mutate()}>
			{start.isPending
				? germanCopy("Starting…", "Wird gestartet …")
				: item.handedInAt
					? germanCopy("Resume review", "Prüfung fortsetzen")
					: germanCopy("Start task", "Aufgabe starten")}
		</Button>
	);
}
