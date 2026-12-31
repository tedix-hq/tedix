import { CheckCircle, Circle } from "@phosphor-icons/react";
import { germanCopy } from "@/shared/os-copy-de";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useGetStartedSteps } from "@/components/get-started";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { userProfileQueryOptions } from "@/lib/query-options/admin";

export function GetStartedChecklist({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const steps = useGetStartedSteps();
	const hide = useMutation({
		mutationFn: () =>
			osApi.userProfile.completeWelcome({ hideChecklist: true }),
		onSuccess: () => {
			queryClient.setQueryData(userProfileQueryOptions().queryKey, (profile) =>
				profile ? { ...profile, getStartedHidden: true } : profile,
			);
			onClose();
		},
	});
	const skip = useMutation({
		mutationFn: () =>
			osApi.userProfile.completeWelcome({ skipComputerStep: true }),
		onSuccess: () => {
			queryClient.setQueryData(userProfileQueryOptions().queryKey, (profile) =>
				profile ? { ...profile, computerStepSkipped: true } : profile,
			);
		},
	});
	// Reopening continues at the first step that still needs action.
	const next = steps?.find((step) => !step.done);
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{germanCopy("Get started", "Loslegen")}</DialogTitle>
					<DialogDescription>
						{steps
							? germanCopy(
									"Each step is ticked once it is done. Pick up where you left off.",
									"Erledigte Schritte werden abgehakt. Mach dort weiter, wo du aufgehört hast.",
								)
							: germanCopy(
									"You're ready. Every step is done.",
									"Alles bereit. Alle Schritte sind erledigt.",
								)}
					</DialogDescription>
				</DialogHeader>
				<ul className="m-0 grid list-none gap-1 p-0">
					{steps?.map((step) => (
						<li className="flex items-center gap-2" key={step.id}>
							<OsRouterLink
								className="flex min-w-0 flex-1 items-start gap-3 rounded-md px-2 py-2 text-kumo-default no-underline hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-kumo-focus"
								onClick={onClose}
								to={step.to}
								search={step.search}
							>
								{step.done ? (
									<CheckCircle
										aria-label={
											step.skipped
												? germanCopy("Skipped", "Übersprungen")
												: germanCopy("Done", "Erledigt")
										}
										className="mt-0.5 shrink-0 text-kumo-success"
										size={18}
										weight="fill"
									/>
								) : (
									<Circle
										aria-label={germanCopy("Not done yet", "Noch offen")}
										className="mt-0.5 shrink-0 text-kumo-subtle"
										size={18}
									/>
								)}
								<span className="grid gap-0.5">
									<Text as="span" weight="medium">
										{step.title}
									</Text>
									<Text as="span" role="label" tone="secondary">
										{step.description}
									</Text>
								</span>
							</OsRouterLink>
							{step.optional && !step.done ? (
								<Button
									aria-label={germanCopy(
										`Skip: ${step.title}`,
										`Überspringen: ${step.title}`,
									)}
									disabled={skip.isPending}
									onClick={() => skip.mutate()}
									variant="ghost"
								>
									{germanCopy("Skip", "Überspringen")}
								</Button>
							) : null}
						</li>
					))}
				</ul>
				{skip.isError ? (
					<p role="alert">
						{germanCopy(
							"The step was not skipped. Check your connection and try again.",
							"Der Schritt wurde nicht übersprungen. Prüfe deine Verbindung und versuche es erneut.",
						)}
					</p>
				) : null}
				{hide.isError ? (
					<p role="alert">
						{germanCopy(
							"The list was not hidden. Check your connection and try again.",
							"Die Liste wurde nicht ausgeblendet. Prüfe deine Verbindung und versuche es erneut.",
						)}
					</p>
				) : null}
				<DialogFooter>
					{steps ? (
						<Button
							disabled={hide.isPending}
							onClick={() => hide.mutate()}
							variant="ghost"
						>
							{germanCopy("Hide this list", "Liste ausblenden")}
						</Button>
					) : null}
					{next ? (
						<Button
							className="h-auto whitespace-normal"
							onClick={onClose}
							render={<OsRouterLink to={next.to} search={next.search} />}
						>
							{germanCopy(`Continue: ${next.title}`, `Weiter: ${next.title}`)}
						</Button>
					) : (
						<Button onClick={onClose}>
							{germanCopy("Close", "Schließen")}
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
