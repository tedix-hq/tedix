export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{20,200}$/;
export const TENANT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
export const TRACE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
export const MAX_REFRESH_TOKEN_LENGTH = 16_384;
export const AUTH_SESSION_COOKIE = "TEDIX_AUTH_SESSION_ID";
export const AUTH_SESSION_MAX_AGE_SECONDS = 28 * 24 * 60 * 60;
export const OUTBOUND_CALLBACK_PATH = "/tedix/session/outbound/callback";
