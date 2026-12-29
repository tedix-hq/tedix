import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/kumo/alert-dialog";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { providerSecret, supportsChat } from "./coding-models-shared";

export function RemoveProviderDialog({
	open,
	onOpenChange,
	provider,
	uses,
	confirmedUses,
	onConfirmUse,
	failed,
	checking,
	onRetry,
	ready,
	onRemove,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	provider: RunnerProvider | undefined;
	uses: readonly { key: string; label: string }[] | null;
	confirmedUses: ReadonlySet<string>;
	onConfirmUse: (key: string, checked: boolean) => void;
	failed: boolean;
	checking: boolean;
	onRetry: () => void;
	ready: boolean;
	onRemove: () => void;
}) {
	const removesKey = provider && providerSecret(provider);
	return (
		<AlertDialog open={open} onOpenChange={onOpenChange}>
			<AlertDialogContent size="sm">
				<AlertDialogHeader>
					<AlertDialogTitle>
						Remove {provider?.name ?? "provider"}?
					</AlertDialogTitle>
					<AlertDialogDescription>
						{removesKey
							? "Tedix stops using it at once and deletes its stored key. To use it again, add the key again."
							: "Tedix stops using this provider immediately. You can add it again from Add provider."}
					</AlertDialogDescription>
				</AlertDialogHeader>
				<div className="grid gap-2 pb-3">
					{failed ? (
						<>
							<Text role="body">Couldn’t check what uses this provider.</Text>
							<Button
								size="sm"
								variant="outline"
								disabled={checking}
								onClick={onRetry}
							>
								Try again
							</Button>
						</>
					) : !uses ? (
						<div
							role="status"
							aria-label="Checking what uses this provider"
							className="grid gap-2"
						>
							{[0, 1].map((row) => (
								<div key={row} className="flex items-start gap-2">
									<Skeleton className="size-4 shrink-0 rounded-sm" />
									<Skeleton className="h-5 w-3/4" />
								</div>
							))}
						</div>
					) : uses.length ? (
						<>
							<Text role="body" weight="medium">
								Confirm each use before removing this provider.
							</Text>
							<fieldset className="grid gap-2">
								<legend className="sr-only">Uses to confirm</legend>
								{uses.map(({ key, label }) => (
									<label key={key} className="flex items-start gap-2">
										<span className="flex h-lh shrink-0 items-center">
											<Checkbox
												aria-label={label}
												checked={confirmedUses.has(key)}
												onCheckedChange={(checked) =>
													onConfirmUse(key, checked === true)
												}
											/>
										</span>
										<Text
											as="span"
											role="body"
											className="min-w-0 wrap-anywhere"
										>
											{label}
										</Text>
									</label>
								))}
							</fieldset>
						</>
					) : (
						<Text role="body">
							{provider && !provider.enabled
								? "It is turned off, so what used its models has already stopped."
								: "No default, coding rule or open task uses it."}
						</Text>
					)}
					{provider?.enabled && supportsChat(provider) && (
						<Text role="body" tone="secondary">
							Chats that use its models stop. Each one asks the person to choose
							another model before it answers again.
						</Text>
					)}
				</div>
				<AlertDialogFooter>
					<AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
					<AlertDialogAction
						size="sm"
						variant="destructive"
						disabled={!ready}
						onClick={onRemove}
					>
						{removesKey ? "Remove provider and key" : "Remove provider"}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
