import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import {
	accountLabel as accountDisplayLabel,
	friendlyProviderName,
} from "@/components/account-list-model";
import { ConnectionToolSummary } from "@/components/connection-tool-summary";

export type PendingConnect = ConnectionInventoryRow & {
	requestedScopes?: string[];
	/** Replaces a working credential, so the dialog states the consequence. */
	reconnect?: boolean;
	/** Signs in with a new named account of an app that will send events. */
	newEventSource?: boolean;
};

export function PendingConnectDialog({
	pendingConnect,
	canConfirmConnect,
	onCancel,
	onContinue,
}: {
	pendingConnect: PendingConnect | null;
	canConfirmConnect: boolean;
	onCancel: () => void;
	onContinue: (target: PendingConnect) => void;
}) {
	return (
		<Dialog
			open={pendingConnect !== null}
			onOpenChange={(open) => {
				if (!open) onCancel();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>
						{pendingConnect?.reconnect ? "Reconnect" : "Connect"}{" "}
						{pendingConnect
							? friendlyProviderName(pendingConnect.provider)
							: null}
						{pendingConnect?.reconnect ? "?" : null}
					</DialogTitle>
					<DialogDescription>
						{pendingConnect?.scope === "tenant"
							? "Apps in this organization will use this account."
							: "Only you will be able to use this account."}{" "}
						{pendingConnect?.reconnect
							? pendingConnect.provider.connectionType === "api_key"
								? "You will enter a new key. It replaces the current key right away, and every app that uses it switches to the new key."
								: pendingConnect.connectionInstanceId
									? `Sign in with the original account for ${accountDisplayLabel(pendingConnect)}. This replaces the current sign-in.`
									: "You will sign in again. The new sign-in replaces the current one right away. If you sign in as a different account, apps use that account from then on."
							: null}{" "}
						{pendingConnect?.provider.connectionType === "api_key"
							? "Nothing changes until you save the key."
							: pendingConnect?.newEventSource
								? "Tedix adds a private app for it, so it can send events. No tedi gets them until you choose one."
								: "Nothing changes until you finish with the provider."}
					</DialogDescription>
				</DialogHeader>
				{pendingConnect && (
					<ConnectionToolSummary
						providerName={friendlyProviderName(pendingConnect.provider)}
						capabilities={pendingConnect.toolCapabilities}
						incomplete={pendingConnect.toolCapabilitiesComplete === false}
						safetyNote
					/>
				)}
				{pendingConnect?.requestedScopes?.length ? (
					<Collapsible>
						<CollapsibleDefaultTrigger className="w-fit">
							Details
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<Text role="label" tone="secondary" className="pt-2">
								OAuth scopes: {pendingConnect.requestedScopes.join(", ")}
							</Text>
						</CollapsibleDefaultContent>
					</Collapsible>
				) : null}
				{!canConfirmConnect && (
					<Alert>
						<AlertTitle>You need permission to set this up</AlertTitle>
						<AlertDescription>
							Ask an organization admin to set it up or to give you access.
							Nothing has changed.
						</AlertDescription>
					</Alert>
				)}
				<DialogFooter>
					<Button variant="outline" onClick={onCancel}>
						Cancel
					</Button>
					<Button
						disabled={!canConfirmConnect}
						onClick={() => {
							if (pendingConnect) onContinue(pendingConnect);
						}}
					>
						Continue
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
