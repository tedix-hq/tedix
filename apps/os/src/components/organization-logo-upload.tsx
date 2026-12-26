import { ImageSquare, Trash, UploadSimple } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/kumo/avatar";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { cn } from "@/lib/utils";

const ACCEPTED_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/svg+xml",
	"image/gif",
];
const MAX_SIZE = 5 * 1024 * 1024; // 5MB

/**
 * Mint a one-time upload URL, POST the file straight to Cloudflare (bypassing
 * Worker body limits), then confirm so the server binds the delivery URL to
 * the organization.
 */
async function directCreatorUpload(
	organizationId: string,
	file: File,
): Promise<{ url: string }> {
	const { imageId, uploadURL } = await osApi.images.requestUpload({
		entityType: "organization",
		entityId: organizationId,
	});

	const form = new FormData();
	form.append("file", file);
	const res = await fetch(uploadURL, { method: "POST", body: form });
	if (!res.ok) {
		throw new Error(`Upload failed (${res.status})`);
	}

	return osApi.images.confirmUpload({
		entityType: "organization",
		entityId: organizationId,
		imageId,
	});
}

export function OrganizationLogoUpload({
	organizationId,
	currentImageUrl,
	fallbackText,
	title,
	onChanged,
}: {
	organizationId: string;
	currentImageUrl?: string | null;
	fallbackText?: string;
	/** Names the organization beside its logo when the control is a list row. */
	title?: string;
	onChanged: () => void;
}) {
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [previewUrl, setPreviewUrl] = useState<string | null>(null);
	const [failure, setFailure] = useState<string | null>(null);
	const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);

	const displayUrl = previewUrl || currentImageUrl;
	const initials = fallbackText
		?.split(" ")
		.map((w) => w[0])
		.join("")
		.slice(0, 2)
		.toUpperCase();

	const uploadMutation = useMutation({
		mutationFn: (file: File) => directCreatorUpload(organizationId, file),
		onSuccess: (data) => {
			setPreviewUrl(data.url);
			setFailure(null);
			onChanged();
		},
		onError: (error) => setFailure(errorMessage(error, "Upload failed")),
	});

	const deleteMutation = useMutation({
		mutationFn: () =>
			osApi.images.delete({
				entityType: "organization",
				entityId: organizationId,
			}),
		onSuccess: () => {
			setPreviewUrl(null);
			setFailure(null);
			setConfirmRemoveOpen(false);
			onChanged();
		},
	});

	const handleFile = useCallback(
		(file: File) => {
			if (!ACCEPTED_TYPES.includes(file.type)) {
				setFailure("Please upload a PNG, JPEG, WebP, SVG, or GIF image");
				return;
			}
			if (file.size > MAX_SIZE) {
				setFailure("Image must be under 5MB");
				return;
			}
			setFailure(null);
			uploadMutation.mutate(file);
		},
		[uploadMutation],
	);

	const isPending = uploadMutation.isPending || deleteMutation.isPending;

	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-3">
				<Avatar
					className={cn(
						title ? "size-10" : "size-16",
						"shrink-0",
						isPending && "opacity-60",
					)}
				>
					{displayUrl ? (
						<AvatarImage src={displayUrl} alt={fallbackText || "Logo"} />
					) : null}
					<AvatarFallback>
						{isPending ? (
							<Loader size={20} />
						) : initials ? (
							initials
						) : (
							<ImageSquare className="h-5 w-5" />
						)}
					</AvatarFallback>
				</Avatar>
				{title ? (
					<Text as="p" className="min-w-32 flex-1 wrap-anywhere">
						{title}
					</Text>
				) : null}
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={isPending}
						onClick={() => fileInputRef.current?.click()}
					>
						<UploadSimple className="mr-1.5 h-3.5 w-3.5" />
						Upload
					</Button>
					{displayUrl ? (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							disabled={isPending}
							onClick={() => {
								deleteMutation.reset();
								setConfirmRemoveOpen(true);
							}}
						>
							<Trash className="mr-1.5 h-3.5 w-3.5" />
							Remove
						</Button>
					) : null}
					<input
						ref={fileInputRef}
						type="file"
						aria-label={`Upload ${fallbackText || "organization"} logo`}
						accept={ACCEPTED_TYPES.join(",")}
						className="hidden"
						onChange={(event) => {
							const file = event.target.files?.[0];
							if (file) handleFile(file);
							event.target.value = "";
						}}
					/>
				</div>
			</div>
			{failure ? (
				<Text aria-atomic="true" aria-live="assertive" tone="error">
					{failure}
				</Text>
			) : null}
			<ConfirmDialog
				open={confirmRemoveOpen}
				onOpenChange={setConfirmRemoveOpen}
				title="Remove organization logo?"
				description="This removes the current logo. You can upload a new one at any time."
				confirmLabel="Remove logo"
				pendingLabel="Removing…"
				retryLabel="Try again"
				destructive
				isPending={deleteMutation.isPending}
				error={deleteMutation.error}
				onConfirm={() => deleteMutation.mutate()}
			/>
		</div>
	);
}
