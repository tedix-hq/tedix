import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck, Trash, UploadSimple } from "@phosphor-icons/react";
import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import { AccountFrame } from "@/account/account-frame";
import { osApi } from "@/lib/api";
import { OutboundStyleProfile } from "@/components/outbound-card";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { useOsIdentity } from "@/lib/use-os-identity";
import { resolveOsTenant } from "@/shared/os-tenant";
import { buildBrokerStartPath } from "@/shared/session-status";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/kumo/alert-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/kumo/avatar";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Loader } from "@/components/kumo/loader";
import { SettingsSection } from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";

const ACCEPTED_AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"];
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

function profileInitials(name: string, email: string): string {
	const source = name.trim() || email.split("@")[0] || "T";
	return source
		.split(/\s+/)
		.map((part) => part[0])
		.join("")
		.slice(0, 2)
		.toUpperCase();
}

function errorMessage(error: unknown, fallback: string): string {
	if (error instanceof Error && error.message.trim()) return error.message;
	return fallback;
}

async function uploadUserAvatar(file: File) {
	const { imageId, uploadURL, uploadNonce } =
		await osApi.userProfile.requestAvatarUpload({});
	const form = new FormData();
	form.append("file", file);
	const response = await fetch(uploadURL, { method: "POST", body: form });
	if (!response.ok)
		throw new Error(`Avatar upload failed (${response.status})`);
	return osApi.userProfile.confirmAvatarUpload({ imageId, uploadNonce });
}

export function ProfilePage() {
	const queryClient = useQueryClient();
	const brokerIdentity = useOsIdentity();
	const localEvaluation =
		resolveOsTenant(window.location.hostname).kind === "local";
	const profile = useQuery({
		...userProfileQueryOptions(),
		enabled: !localEvaluation,
	});
	const [name, setName] = useState("");
	const [avatarFailure, setAvatarFailure] = useState<string | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const currentName = profile.data?.name ?? brokerIdentity.name;
	const currentEmail = profile.data?.email ?? brokerIdentity.email;
	const currentAvatar =
		profile.data?.avatarUrl ?? brokerIdentity.avatarUrl ?? null;

	useEffect(() => {
		setName(currentName);
	}, [currentName, profile.data?.revision]);

	const updateName = useMutation({
		mutationFn: (nextName: string) =>
			osApi.userProfile.updateMine({
				name: nextName,
				expectedRevision: profile.data?.revision ?? 0,
			}),
		onSuccess: (updated) => {
			queryClient.setQueryData(userProfileQueryOptions().queryKey, updated);
			setName(updated.name ?? "");
			toast.success("Profile updated");
		},
	});

	const uploadAvatar = useMutation({
		mutationFn: uploadUserAvatar,
		onSuccess: (result) => {
			queryClient.setQueryData(
				userProfileQueryOptions().queryKey,
				(previous: typeof profile.data) =>
					previous
						? { ...previous, avatarUrl: result.url, revision: result.revision }
						: previous,
			);
			setAvatarFailure(null);
			void queryClient.invalidateQueries({
				queryKey: userProfileQueryOptions().queryKey,
			});
			toast.success("Avatar updated");
		},
		onError: (error) =>
			setAvatarFailure(errorMessage(error, "Avatar upload failed")),
	});

	const deleteAvatar = useMutation({
		mutationFn: () =>
			osApi.userProfile.deleteAvatar({
				expectedRevision: profile.data?.revision ?? 0,
			}),
		onSuccess: (result) => {
			queryClient.setQueryData(
				userProfileQueryOptions().queryKey,
				(previous: typeof profile.data) =>
					previous
						? { ...previous, avatarUrl: null, revision: result.revision }
						: previous,
			);
			setAvatarFailure(null);
			void queryClient.invalidateQueries({
				queryKey: userProfileQueryOptions().queryKey,
			});
			toast.success("Avatar removed");
		},
		onError: (error) =>
			setAvatarFailure(errorMessage(error, "Avatar removal failed")),
	});

	const submitName = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const trimmed = name.trim();
		if (!trimmed || !profile.data || trimmed === currentName) return;
		updateName.mutate(trimmed);
	};

	const handleFile = (file: File) => {
		if (!ACCEPTED_AVATAR_TYPES.includes(file.type)) {
			setAvatarFailure("Choose a PNG, JPEG, or WebP image.");
			return;
		}
		if (file.size > MAX_AVATAR_BYTES) {
			setAvatarFailure("Choose an image smaller than 5 MB.");
			return;
		}
		setAvatarFailure(null);
		uploadAvatar.mutate(file);
	};

	const frame = (children: ReactNode) => (
		<AccountFrame
			activePath="/account/profile"
			email={currentEmail}
			signOut={!localEvaluation}
			title="Profile"
			description="Your name and photo show in every Tedix organization you belong to."
		>
			{children}
		</AccountFrame>
	);

	if (!localEvaluation && profile.isLoading) {
		return frame(
			<>
				<SettingsSection
					heading="Photo"
					headingId="profile-photo"
					description="PNG, JPEG or WebP, up to 5 MB."
				>
					<div
						role="status"
						aria-busy="true"
						aria-label="Loading your photo"
						className="flex flex-wrap items-center gap-4"
					>
						<Skeleton className="size-20 rounded-full" />
						<Skeleton className="h-8 w-28" />
					</div>
				</SettingsSection>
				<SettingsSection
					heading="Name and email"
					headingId="profile-details"
					description="Your sign-in provider confirms and manages your email."
				>
					<div
						role="status"
						aria-busy="true"
						aria-label="Loading your name and email"
						className="grid max-w-xl gap-4"
					>
						<Skeleton className="h-9 w-full" />
						<Skeleton className="h-9 w-full" />
						<Skeleton className="h-8 w-24" />
					</div>
				</SettingsSection>
			</>,
		);
	}

	if (!localEvaluation && profile.isError) {
		return frame(
			<LoadError
				title="Could not load your profile"
				error={profile.error}
				onRetry={() => profile.refetch()}
				retrying={profile.isFetching}
			/>,
		);
	}

	const avatarPending = uploadAvatar.isPending || deleteAvatar.isPending;
	const normalizedName = name.trim();
	const canSaveName =
		!localEvaluation &&
		Boolean(profile.data) &&
		normalizedName.length > 0 &&
		normalizedName !== currentName &&
		!updateName.isPending &&
		!avatarPending;

	return frame(
		<>
			{localEvaluation ? (
				<Alert>
					<AlertTitle>Local profile</AlertTitle>
					<AlertDescription>
						This session on your machine uses a fixed local profile. Changes
						here are not saved.
					</AlertDescription>
				</Alert>
			) : null}

			<SettingsSection
				heading="Photo"
				headingId="profile-photo"
				description="PNG, JPEG or WebP, up to 5 MB."
			>
				<div className="flex flex-wrap items-center gap-4">
					<Avatar className="size-20">
						{currentAvatar ? <AvatarImage src={currentAvatar} alt="" /> : null}
						<AvatarFallback className="type-tedix-section font-semibold">
							{avatarPending ? (
								<Loader size="sm" />
							) : (
								profileInitials(currentName, currentEmail)
							)}
						</AvatarFallback>
					</Avatar>
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={
								localEvaluation || avatarPending || updateName.isPending
							}
							onClick={() => fileInputRef.current?.click()}
						>
							<UploadSimple size={15} aria-hidden="true" />
							Upload photo
						</Button>
						{currentAvatar ? (
							<AlertDialog>
								<AlertDialogTrigger
									render={
										<Button
											type="button"
											size="sm"
											variant="ghost"
											disabled={
												localEvaluation || avatarPending || updateName.isPending
											}
										>
											<Trash size={15} aria-hidden="true" />
											Remove
										</Button>
									}
								/>
								<AlertDialogContent>
									<AlertDialogHeader>
										<AlertDialogTitle>Remove your photo?</AlertDialogTitle>
										<AlertDialogDescription>
											Your photo will be removed from every Tedix organization
											you belong to. You can upload a new one later.
										</AlertDialogDescription>
									</AlertDialogHeader>
									<AlertDialogFooter>
										<AlertDialogCancel>Cancel</AlertDialogCancel>
										<AlertDialogAction
											variant="destructive"
											disabled={avatarPending}
											onClick={() => deleteAvatar.mutate()}
										>
											Remove
										</AlertDialogAction>
									</AlertDialogFooter>
								</AlertDialogContent>
							</AlertDialog>
						) : null}
						<input
							ref={fileInputRef}
							type="file"
							accept={ACCEPTED_AVATAR_TYPES.join(",")}
							className="sr-only"
							aria-label="Choose profile photo"
							onChange={(event) => {
								const file = event.target.files?.[0];
								if (file) handleFile(file);
								event.target.value = "";
							}}
						/>
					</div>
				</div>
				{avatarFailure ? (
					<div role="alert">
						<Text role="control" tone="error">
							{avatarFailure}
						</Text>
					</div>
				) : null}
			</SettingsSection>

			<SettingsSection
				heading="Name and email"
				headingId="profile-details"
				description="Your sign-in provider confirms and manages your email."
			>
				<form className="grid max-w-xl gap-4" onSubmit={submitName}>
					<div className="grid gap-1.5">
						<Label htmlFor="profile-name">
							<span id="profile-name-label">Display name</span>
						</Label>
						<Input
							id="profile-name"
							aria-labelledby="profile-name-label"
							value={name}
							maxLength={100}
							disabled={localEvaluation}
							onChange={(event) => setName(event.target.value)}
						/>
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor="profile-email">
							<span id="profile-email-label">Email</span>
						</Label>
						<Input
							id="profile-email"
							aria-labelledby="profile-email-label"
							value={currentEmail}
							readOnly
							disabled
						/>
					</div>
					{updateName.isError ? (
						<Alert variant="destructive">
							<AlertTitle>Your name was not saved</AlertTitle>
							<AlertDescription>
								{errorMessage(updateName.error, "Try again.")}
							</AlertDescription>
						</Alert>
					) : null}
					<div>
						<Button
							type="submit"
							disabled={!canSaveName}
							loading={updateName.isPending}
						>
							Save name
						</Button>
					</div>
				</form>
			</SettingsSection>

			<SettingsSection
				heading="Sign-in and security"
				headingId="profile-security"
				description="Tedix Identity manages your passkeys, two-step sign-in, account recovery and active sessions. Tedix does not keep a separate password for your profile."
			>
				{!localEvaluation ? (
					<div className="grid max-w-xl justify-items-start gap-3">
						<Text>
							To change how you sign in, sign out and confirm your email again.
							Choose Continue by email when asked.
						</Text>
						<Button
							variant="secondary"
							icon={<ShieldCheck size={15} aria-hidden="true" />}
							render={
								<a
									href={buildBrokerStartPath("/auth/session-broker", {
										operation: "logout",
										redirectTo: "/account/profile",
									})}
								/>
							}
						>
							Sign out to change sign-in
						</Button>
					</div>
				) : null}
			</SettingsSection>
			{resolveOsTenant(window.location.hostname).kind === "tenant" ? (
				<OutboundStyleProfile />
			) : null}
		</>,
	);
}
