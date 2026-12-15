/** Phone-only 44px hit area for a short inline link; desktop is unchanged. */
export const PHONE_INLINE_LINK =
	"max-sm:inline-flex max-sm:min-h-11 max-sm:items-center";

export function counted(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
