import { useId, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";

export function AddModelForm({
	providerName,
	slugs,
	busy,
	onAddModels,
}: {
	providerName: string;
	slugs: string[];
	busy: boolean;
	onAddModels: (slugs: string[]) => Promise<boolean>;
}) {
	const [newModel, setNewModel] = useState("");
	const [alreadyListed, setAlreadyListed] = useState(false);
	const alreadyListedId = useId();
	return (
		<form
			className="grid gap-1"
			onSubmit={async (event) => {
				event.preventDefault();
				const slug = newModel.trim();
				if (busy || !slug) return;
				if (slugs.includes(slug)) {
					setAlreadyListed(true);
					return;
				}
				setAlreadyListed(false);
				if (await onAddModels([slug])) {
					setNewModel((current) => (current === newModel ? "" : current));
				}
			}}
		>
			<div className="flex items-center gap-2">
				<Input
					size="sm"
					className="min-w-0 flex-1 sm:max-w-72"
					aria-label={`Add a ${providerName} model by id`}
					aria-invalid={alreadyListed || undefined}
					aria-describedby={alreadyListed ? alreadyListedId : undefined}
					placeholder="Add a model by id"
					value={newModel}
					onChange={(event) => {
						setNewModel(event.target.value);
						setAlreadyListed(false);
					}}
				/>
				<Button
					type="submit"
					size="sm"
					variant="outline"
					disabled={busy || !newModel.trim()}
				>
					Add model
				</Button>
			</div>
			<div id={alreadyListedId} aria-live="polite">
				{alreadyListed && (
					<Text role="caption" tone="error">
						Already listed
					</Text>
				)}
			</div>
		</form>
	);
}
