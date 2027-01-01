import { useMutation, useQueryClient } from "@tanstack/react-query";
import { OUTPUT_VERSION_NAME_MAX_LENGTH } from "@tedix/api-contract/schemas/os-output-version-name";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQuery } from "@/lib/os-query-options";

export function OutputVersionName({
	outputId,
	revision,
	name,
}: {
	outputId: string;
	revision: number;
	name?: string;
}) {
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<string | null>(null);
	const save = useMutation({
		mutationFn: (name: string) =>
			osApi.osWorkspaces.outputs.nameRevision({ outputId, revision, name }),
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.outputs.history.key({
					input: { outputId },
				}),
			});
			setDraft(null);
		},
	});
	if (draft === null)
		return (
			<div>
				<Button
					variant="outline"
					size="sm"
					onClick={() => {
						save.reset();
						setDraft(name ?? "");
					}}
				>
					{name ? "Rename version" : "Name version"}
				</Button>
			</div>
		);
	const value = draft.trim();
	return (
		<form
			className="grid gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (value && value !== name && !save.isPending) save.mutate(value);
			}}
		>
			<Input
				label="Version name"
				autoFocus
				value={draft}
				maxLength={OUTPUT_VERSION_NAME_MAX_LENGTH}
				onChange={(event) => setDraft(event.target.value)}
				disabled={save.isPending}
			/>
			{save.isError && (
				<p role="alert" className="text-sm text-kumo-danger">
					{fileActionRefusal(save.error, "name this version")}
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				<Button
					type="submit"
					size="sm"
					loading={save.isPending}
					disabled={!value || value === name || save.isPending}
				>
					Save name
				</Button>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={save.isPending}
					onClick={() => setDraft(null)}
				>
					Cancel
				</Button>
			</div>
		</form>
	);
}
