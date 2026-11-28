import { WorkTriageGrantSchema } from "@tedix/api-contract/schemas/work-specification-policy";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function WorkProjectTriage({
	projectId,
	leadTediId,
	grant,
}: {
	projectId: string;
	leadTediId: string;
	grant: unknown;
}) {
	const authority = useOsOperationalContext();
	const client = useQueryClient();
	const [open, setOpen] = useState(false);
	const current = WorkTriageGrantSchema.safeParse(grant);
	const enabled = current.success && current.data.tediId === leadTediId;
	const save = useMutation({
		mutationFn: () =>
			osApi.projects.update({
				id: projectId,
				workTriage: enabled
					? null
					: { version: 1, tediId: leadTediId, executors: ["any-local"] },
			}),
		onSuccess: async () => {
			setOpen(false);
			await client.invalidateQueries({ queryKey: osQueryKeys.projects() });
		},
	});
	if (authority.data?.authority.role !== "owner") return null;
	const label = enabled ? "Revoke triage permission" : "Allow lead to triage";
	return (
		<section
			aria-label="Automatic triage"
			className="grid justify-items-start gap-2"
		>
			<Text as="h2" role="label">
				Automatic triage
			</Text>
			<Text as="p" role="body" tone="secondary" className="m-0">
				{enabled
					? "The project lead can triage routine proposals."
					: "The project lead needs permission to triage routine proposals."}
			</Text>
			<Button type="button" variant="outline" onClick={() => setOpen(true)}>
				{label}
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={label}
				description={
					enabled
						? "The lead will lose this project's delegated triage permission."
						: "The lead can file and accept routine proposals for this project, send them to an eligible local runner, and close confirmed duplicates. Existing ownership and sensitive proposals remain protected."
				}
				confirmLabel={label}
				pendingLabel="Saving…"
				isPending={save.isPending}
				error={save.error}
				onConfirm={() => save.mutate()}
			/>
		</section>
	);
}
