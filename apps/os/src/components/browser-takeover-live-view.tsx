import { useEffect, useState } from "react";
import { BrowserTakeoverStatusSchema } from "@tedix/api-contract/schemas/tedi-browser-policy";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";

// Control URLs belong only to the mounted operator view, never to the chat
// ledger, browser history, or a shared query cache.
export function BrowserTakeoverLiveView({
	approvalId,
	chat = false,
	endsSession = false,
}: {
	approvalId: string;
	chat?: boolean;
	endsSession?: boolean;
}) {
	return (
		<OperatorView
			key={approvalId}
			id={approvalId}
			chat={chat}
			endsSession={endsSession}
		/>
	);
}

function OperatorView({
	id,
	chat,
	endsSession,
}: {
	id: string;
	chat: boolean;
	endsSession: boolean;
}) {
	const [active, setActive] = useState(false);
	const [url, setUrl] = useState<string>();
	const [notice, setNotice] = useState("");
	const [returning, setReturning] = useState(false);
	useEffect(() => {
		if (!active) return;
		let disposed = false;
		let targetId: string | undefined;
		let timer: number | undefined;
		let expiration: number | undefined;
		function stop(
			message = "Browser control is unavailable. Check the approval or request another handoff.",
		) {
			if (disposed) return;
			setUrl(undefined);
			setActive(false);
			setNotice(message);
		}
		async function refresh() {
			try {
				const status = BrowserTakeoverStatusSchema.parse(
					await osApi.tediApprovals.getBrowserTakeoverStatus({ id }),
				);
				if (disposed) return;
				if (status.personStartedBrowser)
					return stop(
						"Open the Browser tab in the chat to use this cloud browser.",
					);
				const target = targetId
					? status.targets.find((t) => t.targetId === targetId)
					: status.targets[0];
				const expires = Date.parse(status.urlExpiresAt ?? "");
				if (
					status.status !== "pending" ||
					!status.sameSession ||
					!target ||
					!Number.isFinite(expires) ||
					expires <= Date.now()
				)
					return stop();
				if (!targetId) {
					targetId = target.targetId;
					setUrl(target.url);
					expiration = window.setTimeout(stop, expires - Date.now());
				}
				// Recheck authority without navigating the operator away mid-input.
				timer = window.setTimeout(refresh, 5000);
			} catch {
				stop();
			}
		}
		void refresh();
		return () => {
			disposed = true;
			window.clearTimeout(timer);
			window.clearTimeout(expiration);
		};
	}, [active, id]);
	function close() {
		setActive(false);
		setUrl(undefined);
	}
	async function giveBack() {
		close();
		setReturning(true);
		try {
			await osApi.tediApprovals.resolve({
				id,
				status: "approved",
				resolution: endsSession
					? "Finished the workspace browser handoff."
					: "Finished the browser step and returned control to the tedi.",
			});
			setNotice(
				endsSession
					? "Browser handoff finished."
					: "Control returned to the tedi.",
			);
		} catch {
			setNotice(
				"Could not finish the browser handoff. Check the approval before continuing.",
			);
		} finally {
			setReturning(false);
		}
	}
	return (
		<div className="grid min-w-0 gap-2">
			{active && url ? (
				<>
					<Text role="caption">You have control. The tedi is paused.</Text>
					<iframe
						title="Control the tedi browser"
						className="h-[min(60vh,600px)] w-full rounded-lg border border-kumo-line"
						src={url}
						referrerPolicy="no-referrer"
						sandbox="allow-scripts allow-same-origin"
					/>
					{chat ? (
						<Button onClick={giveBack}>
							{endsSession ? "Finish handoff" : "Approve and hand back"}
						</Button>
					) : (
						<Text role="caption">
							Approve the request when you finish to return control.
						</Text>
					)}
				</>
			) : null}
			<Button
				variant="outline"
				disabled={returning}
				onClick={() => {
					if (active) close();
					else {
						setNotice("");
						setActive(true);
					}
				}}
			>
				{active ? "Close view" : "Take control"}
			</Button>
			{notice ? (
				<Text role="body" tone="secondary">
					{notice}
				</Text>
			) : null}
		</div>
	);
}
