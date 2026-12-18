import type { osApi } from "@/lib/api";
import type { ClientInput } from "@/lib/os-query-options";

export type TediSettingsDetails = Awaited<ReturnType<typeof osApi.tedis.get>>;

export type TediSettingsEditorProps = {
	tedi: TediSettingsDetails;
	disabled: boolean;
	onSave: (
		changes: Omit<ClientInput<typeof osApi.tedis.update>, "tediId">,
	) => void;
};

export const didSave = (promise: Promise<unknown>): Promise<boolean> =>
	promise.then(() => true).catch(() => false);
