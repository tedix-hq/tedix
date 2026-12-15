import { useStore } from "@tanstack/react-form";
import * as z from "zod";
import { isImeComposing } from "@/lib/keyboard";
import { FormInput } from "@/components/forms/form-input";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";

const RenameAccountSchema = z.object({
	label: z.string().trim().min(1, "Enter an account label").max(100),
});

export function RenamePersonalAccountDialog({
	initialLabel,
	isPending,
	onCancel,
	onSave,
}: {
	initialLabel: string;
	isPending: boolean;
	onCancel: () => void;
	onSave: (label: string) => void;
}) {
	const form = useZodForm({
		schema: RenameAccountSchema,
		defaultValues: { label: initialLabel },
		validateOn: "submit",
		onSubmit: ({ value }) => {
			if (!isPending) onSave(value.label);
		},
	});
	const label = useStore(form.store, (state) => state.values.label);

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onCancel();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Rename personal account</DialogTitle>
					<DialogDescription>
						Use a label such as Work or Personal. Renaming does not change the
						signed-in account or share it with your organization.
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
				>
					<FormField form={form} name="label" label="Account label">
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								maxLength={100}
								autoFocus
								onKeyDown={(event) => {
									if (event.key === "Enter" && isImeComposing(event)) {
										event.preventDefault();
									}
								}}
							/>
						)}
					</FormField>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={onCancel}
							disabled={isPending}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={!label.trim() || isPending}>
							Save account
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
