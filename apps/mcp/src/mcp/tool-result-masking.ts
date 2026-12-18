import {
	redactPersonalDataText,
	redactPersonalDataValue,
} from "@tedix/mcp-shared/personal-data-redact";

export function maskResultValue(value: unknown, enabled: boolean): unknown {
	return enabled ? redactPersonalDataValue(value) : value;
}

export function maskResultText(text: string, enabled: boolean): string {
	return enabled ? redactPersonalDataText(text) : text;
}

export function personalDataRedactionMeta(enabled: boolean) {
	return enabled ? { "tedix/personalDataRedaction": { masked: true } } : {};
}
