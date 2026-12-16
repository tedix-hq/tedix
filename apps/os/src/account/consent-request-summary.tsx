import { Info } from "@phosphor-icons/react";
import type { Ref } from "react";
import { Button } from "@/components/kumo/button";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { CardHeader, CardTitle } from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import { TedixBrandLogo } from "@/shared/tedix-brand";
import {
	CONSENT_STEPS,
	ConsentProgress,
	type ConsentStep,
} from "@/account/consent-controls";

export function ConsentRequestSummary({
	clientId,
	clientHost,
	userEmail,
	step,
	headingRef,
	platformRoleUnavailable,
	onRetryRoleCheck,
}: {
	clientId: string | null;
	clientHost: string | null;
	userEmail: string | undefined;
	step: ConsentStep;
	headingRef: Ref<HTMLHeadingElement>;
	platformRoleUnavailable: boolean;
	onRetryRoleCheck: () => void;
}) {
	const stepIndex = CONSENT_STEPS.findIndex(({ id }) => id === step);
	return (
		<CardHeader className="gap-2.5">
			<div className="flex items-center justify-between gap-3">
				<TedixBrandLogo />
				{clientId ? (
					<PopoverRoot>
						<PopoverTrigger
							render={
								<Button
									variant="ghost"
									size="icon"
									aria-label="Application details"
								/>
							}
						>
							<Info aria-hidden="true" />
						</PopoverTrigger>
						<PopoverContent align="end" className="grid w-80 gap-2 p-3">
							<PopoverTitle>Application details</PopoverTitle>
							<Text role="body" tone="secondary" className="break-all">
								Application ID: {clientId}
							</Text>
							{platformRoleUnavailable ? (
								<>
									<Text role="body" tone="secondary">
										Your current account permissions could not be verified.
									</Text>
									<Button
										variant="outline"
										className="justify-self-start"
										onClick={onRetryRoleCheck}
									>
										Retry permission check
									</Button>
								</>
							) : null}
						</PopoverContent>
					</PopoverRoot>
				) : null}
			</div>
			<ConsentProgress step={step} />
			<CardTitle ref={headingRef} tabIndex={-1} className="type-tedix-dialog">
				{CONSENT_STEPS[stepIndex]?.title}
			</CardTitle>
			{clientHost ? (
				<Text role="body" className="wrap-anywhere">
					{clientHost} is requesting access.
				</Text>
			) : null}
			{userEmail ? (
				<Text role="body" tone="secondary" className="wrap-anywhere">
					Signed in as {userEmail}
				</Text>
			) : null}
		</CardHeader>
	);
}
