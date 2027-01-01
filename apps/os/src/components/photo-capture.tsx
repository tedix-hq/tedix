import { Camera, CloudArrowUp } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { WithTooltip } from "@/components/kumo/tooltip";
import {
	type Capture,
	CAPTURES_CHANGED,
	CAPTURE_SAVED_TOAST,
	listCaptures,
	sendCaptures,
} from "@/lib/capture-outbox";
import { optionalLazy } from "@/lib/optional-lazy";
import { osQuery } from "@/lib/os-query-options";
import { useOsIdentity } from "@/lib/use-os-identity";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useCaptureChoices } from "@/lib/use-capture-choices";
import { germanCopy } from "@/shared/os-copy-de";

const loadDialog = () => import("@/components/photo-capture-dialog");
const PhotoCaptureDialog = optionalLazy(
	async () => (await loadDialog()).PhotoCaptureDialog,
);
/** While the browser reports a connection but the server does not answer. */
const RETRY_MS = 30_000;

/**
 * The header's camera button, and what this device still has to send. The
 * button opens the phone's camera or photo library straight away.
 */
export function PhotoCapture({ phone }: { phone: boolean }) {
	const accountId = useOsIdentity().subject;
	const orgId = useOsOperationalContext().data?.organization.id;
	const client = useQueryClient();
	const navigate = useNavigate();
	const input = useRef<HTMLInputElement>(null);
	const [photo, setPhoto] = useState<File>();
	const [showWaiting, setShowWaiting] = useState(false);
	const [waiting, setWaiting] = useState<Capture[]>([]);
	const open = !!photo || showWaiting;
	// A phone reads the names ahead, so a capture without signal can use them.
	useCaptureChoices(phone);
	useEffect(() => {
		// Fetched ahead: the dialog has to open without a connection too.
		if (phone) void loadDialog().catch(() => undefined);
	}, [phone]);

	const flush = useCallback(async () => {
		if (!orgId || !accountId) return;
		const sent = await sendCaptures({ orgId, accountId });
		if (!sent.length) return;
		void client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		toast.dismiss(CAPTURE_SAVED_TOAST);
		for (const { workItemId } of sent) {
			const id = `capture:${workItemId}`;
			toast.success(germanCopy("Task created", "Aufgabe erstellt"), {
				id,
				actions: [
					{
						children: germanCopy("Open task", "Aufgabe öffnen"),
						onClick: () => {
							toast.dismiss(id);
							void navigate({ href: `/work/items/${workItemId}` });
						},
					},
				],
			});
		}
	}, [client, navigate, orgId, accountId]);

	useEffect(() => {
		if (!orgId || !accountId || typeof indexedDB === "undefined") return;
		const read = () =>
			void listCaptures({ orgId, accountId }).then(setWaiting, () => undefined);
		const send = () => void flush().catch(() => undefined);
		read();
		send();
		window.addEventListener(CAPTURES_CHANGED, read);
		window.addEventListener("online", send);
		return () => {
			window.removeEventListener(CAPTURES_CHANGED, read);
			window.removeEventListener("online", send);
		};
	}, [flush, orgId, accountId]);

	const unsent = waiting.some((capture) => !capture.error);
	useEffect(() => {
		if (!unsent) return;
		const timer = setInterval(
			() => void flush().catch(() => undefined),
			RETRY_MS,
		);
		return () => clearInterval(timer);
	}, [unsent, flush]);

	if (!orgId || !accountId) return null;
	const label = germanCopy("Photo task", "Foto-Aufgabe");
	return (
		// Side by side without a gap, so a phone keeps room for the page name.
		<div className="flex shrink-0 items-center">
			<input
				ref={input}
				type="file"
				accept="image/*"
				hidden
				data-testid="photo-capture-input"
				onChange={(event) => {
					const file = event.currentTarget.files?.[0];
					event.currentTarget.value = "";
					if (file) setPhoto(file);
				}}
			/>
			{waiting.length ? (
				<Button
					type="button"
					size="icon"
					variant="ghost"
					className="relative shrink-0"
					aria-label={germanCopy(
						`Photo tasks not sent: ${waiting.length}`,
						`Nicht gesendete Foto-Aufgaben: ${waiting.length}`,
					)}
					onClick={() => setShowWaiting(true)}
				>
					<CloudArrowUp aria-hidden size={20} />
					<span
						aria-hidden
						className="absolute top-0 right-0 min-w-4 rounded-full bg-kumo-contrast px-1 text-[0.625rem] leading-4 text-kumo-inverse"
					>
						{waiting.length}
					</span>
				</Button>
			) : null}
			<WithTooltip label={label}>
				<Button
					type="button"
					aria-label={label}
					size="icon"
					variant="ghost"
					onClick={() => input.current?.click()}
				>
					<Camera aria-hidden size={20} />
				</Button>
			</WithTooltip>
			{open ? (
				<Suspense fallback={null}>
					<PhotoCaptureDialog
						photo={photo}
						waiting={showWaiting ? waiting : undefined}
						scope={{ orgId, accountId }}
						onSaved={() => void flush().catch(() => undefined)}
						onClose={() => {
							setPhoto(undefined);
							setShowWaiting(false);
						}}
					/>
				</Suspense>
			) : null}
		</div>
	);
}
