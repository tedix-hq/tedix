import type { AdmissionOwner } from "./runtime-admission-types";

export function fail(message: string): never {
	throw new Error(`Runtime admission: ${message}`);
}

export function bounded(value: unknown): string {
	if (typeof value !== "string" || !value || value.length > 512)
		fail("invalid identifier");
	return value;
}

export function hash(value: unknown): string {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
		fail("invalid evidence hash");
	return value;
}

export function generation(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		fail("invalid generation");
	return value;
}

export function owner(value: AdmissionOwner): AdmissionOwner {
	return {
		tediId: value.tediId === null ? null : bounded(value.tediId),
		orgId: value.orgId === null ? null : bounded(value.orgId),
		objectId: bounded(value.objectId),
	};
}

export function same(a: unknown, b: unknown) {
	return JSON.stringify(a) === JSON.stringify(b);
}
