import { osApi } from "@/lib/api";

export const ACCEPTED_AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

export function profileInitials(name: string, email: string): string {
	const source = name.trim() || email.split("@")[0] || "T";
	return source
		.split(/\s+/)
		.map((part) => part[0])
		.join("")
		.slice(0, 2)
		.toUpperCase();
}

export async function uploadUserAvatar(file: File) {
	const { imageId, uploadURL, uploadNonce } =
		await osApi.userProfile.requestAvatarUpload({});
	const form = new FormData();
	form.append("file", file);
	const response = await fetch(uploadURL, { method: "POST", body: form });
	if (!response.ok)
		throw new Error(`Avatar upload failed (${response.status})`);
	return osApi.userProfile.confirmAvatarUpload({ imageId, uploadNonce });
}
