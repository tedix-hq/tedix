import { isRecord } from "@tedix/api-contract/utils/is-record";

export function itemsFromList(value: unknown): Record<string, unknown>[] {
	const rows =
		isRecord(value) && Array.isArray(value.data)
			? value.data
			: Array.isArray(value)
				? value
				: [];
	return rows.filter(isRecord);
}
