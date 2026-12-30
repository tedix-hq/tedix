import { Desktop, DownloadSimple } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { IconFrame } from "@/components/kumo/icon-frame";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import {
	DESKTOP_SETUP_LINK,
	latestMacDownload,
	type MacDownload,
} from "@/lib/this-computer";

/** The one action for this person's computer, with what it does below it. */
function SetupHero({
	title,
	lead,
	children,
}: {
	title: string;
	lead: string;
	children: ReactNode;
}) {
	return (
		<PageSection>
			<SectionHeader className="flex-nowrap gap-3">
				<IconFrame>
					<Desktop size={20} aria-hidden="true" />
				</IconFrame>
				<SectionHeading>
					<SectionTitle>{title}</SectionTitle>
					<SectionDescription>{lead}</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{children}
		</PageSection>
	);
}

export function MacDownloadHero() {
	const [download, setDownload] = useState<MacDownload | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [failed, setFailed] = useState(false);
	const [started, setStarted] = useState(false);
	useEffect(() => {
		let current = true;
		setFailed(false);
		latestMacDownload().then(
			(found) => current && setDownload(found),
			() => current && setFailed(true),
		);
		return () => {
			current = false;
		};
	}, [attempt]);
	const start = () => setStarted(true);
	return (
		<SetupHero
			title="Get the Tedix app for Mac"
			lead="Download and open Tedix to set up this Mac."
		>
			<div className="flex flex-wrap items-center gap-2">
				{failed ? (
					<LoadError
						className="w-full"
						title="Could not find the Mac download"
						help="Check your connection and try again."
						onRetry={() => setAttempt((count) => count + 1)}
					/>
				) : download === null ? (
					<Skeleton className="h-11 w-64 max-w-full" aria-hidden="true" />
				) : download.forThisMac ? (
					<Button
						onClick={start}
						render={<a href={download.forThisMac} />}
						size="lg"
					>
						<DownloadSimple size={18} aria-hidden="true" />
						Download the Tedix app for Mac
					</Button>
				) : (
					<>
						<Button
							onClick={start}
							render={<a href={download.appleSilicon} />}
							size="lg"
						>
							<DownloadSimple size={18} aria-hidden="true" />
							Download for Apple silicon
						</Button>
						<Button
							onClick={start}
							render={<a href={download.intel} />}
							size="lg"
							variant="outline"
						>
							Download for Intel
						</Button>
					</>
				)}
			</div>
			{!failed && (
				<Text as="p" role="label" tone="secondary" aria-live="polite">
					{started
						? "Open the downloaded file, drag Tedix to Applications, then open Tedix and sign in."
						: download === null
							? "Finding the latest version…"
							: download.forThisMac
								? `Version ${download.version}.`
								: `Version ${download.version}. To check your chip, open the Apple menu and choose About This Mac.`}
				</Text>
			)}
		</SetupHero>
	);
}

export function DesktopAppHero() {
	return (
		<SetupHero
			title="Tedix Desktop"
			lead="This step is optional: Tedix works without these apps. See which ones are on this Mac and connect the ones you use."
		>
			<div>
				<Button render={<a href={DESKTOP_SETUP_LINK} />} size="lg">
					Choose apps for this Mac
				</Button>
			</div>
		</SetupHero>
	);
}
