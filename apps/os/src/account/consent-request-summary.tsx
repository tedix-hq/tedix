import { Info } from "@phosphor-icons/react";
import type { ReactNode, Ref } from "react";
import { Button } from "@/components/kumo/button";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Card, CardHeader, CardContent } from "@/components/kumo/card";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { TedixBrandLogo } from "@/shared/tedix-brand";
import {
	CONSENT_STEPS,
	ConsentProgress,
	type ConsentStep,
} from "@/account/consent-controls";

export function ConsentRequestSummary({
	children,
	title,
	description,
	logoutHref,
	loading,
	clientId,
	clientHost,
	userEmail,
	step,
	headingRef,
	platformRoleUnavailable,
	onRetryRoleCheck,
}: {
	children?: ReactNode;
	title?: string;
	description?: string;
	logoutHref?: string;
	loading?: boolean;
	clientId?: string | null;
	clientHost?: string | null;
	userEmail?: string;
	step?: ConsentStep;
	headingRef?: Ref<HTMLHeadingElement>;
	platformRoleUnavailable?: boolean;
	onRetryRoleCheck?: () => void;
}) {
	const current = CONSENT_STEPS.find(({ id }) => id === step);
	return (
		<main className="consent-page" aria-busy={loading || undefined}>
			<Card className="max-w-156">
				<CardHeader className="gap-3">
					<div className="flex items-center justify-between gap-3">
						<TedixBrandLogo size={36} />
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
								<PopoverContent
									align="end"
									className="grid w-80 max-w-[calc(100vw-2rem)] gap-2 p-3"
								>
									<PopoverTitle>Application details</PopoverTitle>
									<Text role="body" tone="secondary" className="break-all">
										Application ID: {clientId}
									</Text>
								</PopoverContent>
							</PopoverRoot>
						) : null}
					</div>
					{step ? <ConsentProgress step={step} /> : null}
					<div className="grid min-w-0 gap-1">
						<h1
							ref={headingRef}
							tabIndex={-1}
							className="wrap-anywhere font-semibold text-kumo-strong type-tedix-dialog"
						>
							{title ?? current?.title}
						</h1>
						{description || clientHost ? (
							<Text role="body" className="wrap-anywhere">
								{description ?? `${clientHost} is requesting access.`}
							</Text>
						) : null}
						{userEmail ? (
							<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
								<Text role="control" tone="secondary" className="wrap-anywhere">
									Signed in as {userEmail}
								</Text>
								{logoutHref ? (
									<Link href={logoutHref}>Switch account</Link>
								) : null}
							</div>
						) : null}
					</div>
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
				</CardHeader>
				<CardContent className="grid grid-cols-1 gap-3">{children}</CardContent>
			</Card>
		</main>
	);
}
