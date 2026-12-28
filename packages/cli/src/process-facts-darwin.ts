import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";
import type { KernelProcessFacts, KernelProcessRow } from "./process-facts";

const PROC_ALL_PIDS = 1;
const PROC_PIDTBSDINFO = 3;
const PROC_PIDVNODEPATHINFO = 9;
const PROC_PIDT_SHORTBSDINFO = 13;
const PROC_PIDUNIQIDENTIFIERINFO = 17;
const CTL_KERN = 1;
const KERN_PROCARGS2 = 69;

function cstr(buf: Uint8Array, offset: number, limit: number): string {
	let end = offset;
	while (end < limit && buf[end] !== 0) end++;
	return new TextDecoder().decode(buf.subarray(offset, end));
}

interface DarwinSymbols {
	proc_listpids(
		type: number,
		typeinfo: number,
		buffer: number,
		buffersize: number,
	): number;
	proc_pidinfo(
		pid: number,
		flavor: number,
		arg: bigint,
		buffer: number,
		buffersize: number,
	): number;
	sysctl(
		name: number,
		namelen: number,
		oldp: number | null,
		oldlenp: number,
		newp: number | null,
		newlen: bigint,
	): number;
	__error(): number;
	mach_timebase_info(info: number): number;
}

let darwinSymbols: DarwinSymbols | null | undefined;

function darwinLib(): DarwinSymbols | undefined {
	if (process.platform !== "darwin") return;
	if (darwinSymbols === undefined) {
		try {
			darwinSymbols = dlopen("libSystem.B.dylib", {
				proc_listpids: {
					args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32],
					returns: FFIType.i32,
				},
				proc_pidinfo: {
					args: [
						FFIType.i32,
						FFIType.i32,
						FFIType.u64,
						FFIType.ptr,
						FFIType.i32,
					],
					returns: FFIType.i32,
				},
				sysctl: {
					args: [
						FFIType.ptr,
						FFIType.u32,
						FFIType.ptr,
						FFIType.ptr,
						FFIType.ptr,
						FFIType.u64,
					],
					returns: FFIType.i32,
				},
				__error: { args: [], returns: FFIType.ptr },
				mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
			}).symbols as unknown as DarwinSymbols;
		} catch {
			darwinSymbols = null;
		}
	}
	return darwinSymbols ?? undefined;
}

function darwinPidInfo(pid: number, flavor: number, size: number) {
	const lib = darwinLib();
	if (!lib) return;
	const buf = new Uint8Array(size);
	const n = lib.proc_pidinfo(pid, flavor, 0n, ptr(buf), buf.length);
	return n > 0 ? { buf, n } : undefined;
}

export function darwinZombie(pid: number) {
	return darwinShortInfo(pid)?.zombie;
}
function darwinShortInfo(pid: number) {
	const row = darwinPidInfo(pid, PROC_PIDT_SHORTBSDINFO, 128);
	if (!row || row.n < 64) return;
	const dv = new DataView(row.buf.buffer);
	if (dv.getUint32(0, true) !== pid) return;
	return {
		zombie: dv.getUint32(12, true) === 5, // pbsi_status == SZOMB
		ppid: dv.getUint32(4, true),
		pgid: dv.getUint32(8, true),
		comm: cstr(row.buf, 16, row.n),
	};
}

/**
 * Per-instance birth token: the kernel's unique process id, which survives
 * exec and is never reused. Older kernels without PROC_PIDUNIQIDENTIFIERINFO
 * fall back to proc_bsdinfo's start time (pbi_pid at offset 8 in the
 * documented layout; a later field inserted before it shifts it to 12, which
 * carries no start time).
 */
function darwinBirth(pid: number): string[] | undefined {
	const unique = darwinPidInfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 64);
	if (unique && unique.n >= 24) {
		const id = new DataView(unique.buf.buffer).getBigUint64(16, true);
		if (id !== 0n) return [String(id)];
	}
	const row = darwinPidInfo(pid, PROC_PIDTBSDINFO, 4096);
	if (
		!row ||
		row.n < 136 ||
		new DataView(row.buf.buffer).getUint32(8, true) !== pid
	)
		return;
	const dv = new DataView(row.buf.buffer);
	const sec = Number(dv.getBigUint64(48, true));
	const usec = Number(dv.getBigUint64(56, true));
	if (
		!(sec > 1_500_000_000 && sec < Date.now() / 1000 + 120) ||
		usec >= 1_000_000
	)
		return;
	return [String(sec), String(usec)];
}

/**
 * The kernel reports the vnode's own path, which is already the real path.
 * It is returned as reported and never opened: opening another process's
 * folder (an app container, Documents) can wait on a macOS privacy prompt
 * nobody answers, and that froze a runner's only thread.
 */
export function darwinCwd(pid: number): string | undefined {
	const row = darwinPidInfo(pid, PROC_PIDVNODEPATHINFO, 8192);
	if (!row || row.n < 200) return;
	for (const offset of [152, 144]) {
		const path = cstr(row.buf, offset, row.n);
		if (path.startsWith("/")) return path;
	}
	for (let i = 128; i < row.n; i++) {
		if (row.buf[i] !== 0x2f) continue;
		const path = cstr(row.buf, i, row.n);
		if (path.length > 1 && /^\/[^\x00-\x1f]*$/.test(path)) return path;
	}
}

/** kern.procargs2: exec path, then the argument vector, then environment. */
let darwinArgvDenied = false;
function darwinArgv(pid: number): string[] | undefined {
	const lib = darwinLib();
	if (!lib || darwinArgvDenied) return;
	const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
	const buf = new Uint8Array(1024 * 1024);
	const len = new BigUint64Array([BigInt(buf.length)]);
	if (lib.sysctl(ptr(mib), 3, ptr(buf), ptr(len), null, 0n) !== 0) {
		// EPERM: the sandbox forbids kern.procargs2 entirely; dead pids retry.
		const errno = new DataView(toArrayBuffer(lib.__error(), 0, 4)).getInt32(
			0,
			true,
		);
		if (errno === 1) darwinArgvDenied = true;
		return;
	}
	const n = Number(len[0]);
	const argc = new DataView(buf.buffer).getInt32(0, true);
	if (argc < 1) return;
	const execPath = cstr(buf, 4, n);
	let offset = 4 + execPath.length + 1;
	while (offset < n && buf[offset] === 0) offset++;
	const strings: string[] = [];
	while (offset < n) {
		const value = cstr(buf, offset, n);
		if (!value.length) break;
		strings.push(value);
		offset += value.length + 1;
	}
	return strings.slice(0, argc);
}

export function darwinFacts(pid: number): KernelProcessFacts | undefined {
	const info = darwinShortInfo(pid);
	const start = darwinBirth(pid);
	if (!info || !start) return;
	return {
		pid,
		ppid: info.ppid,
		pgid: info.pgid,
		start,
		comm: info.comm,
		argv: darwinArgv(pid) ?? [],
		cwd: darwinCwd(pid),
	};
}

export function darwinTable(): KernelProcessRow[] | undefined {
	const lib = darwinLib();
	if (!lib) return;
	const pids = new Int32Array(16384);
	const n = lib.proc_listpids(PROC_ALL_PIDS, 0, ptr(pids), pids.byteLength);
	if (n <= 0) return;
	return Array.from(pids.slice(0, n >> 2)).flatMap((pid) => {
		if (pid <= 0) return [];
		const info = darwinShortInfo(pid);
		return info ? [{ pid, ...info, args: "" }] : [];
	});
}

let darwinNsPerTick: number | undefined;
/** proc_taskinfo times are Mach ticks; on Apple silicon a tick is not 1 ns. */
function darwinTickNs() {
	if (darwinNsPerTick === undefined) {
		const info = new Uint32Array(2);
		darwinNsPerTick =
			darwinLib()?.mach_timebase_info(ptr(info)) === 0 && info[1]
				? info[0]! / info[1]!
				: 1;
	}
	return darwinNsPerTick;
}

/** Cumulative user+system CPU time in nanoseconds. */
export function darwinCpuTime(pid: number): number | undefined {
	const PROC_PIDTASKINFO = 4;
	const row = darwinPidInfo(pid, PROC_PIDTASKINFO, 96);
	if (row && row.n >= 32) {
		const view = new DataView(row.buf.buffer);
		return (
			Number(view.getBigUint64(16, true) + view.getBigUint64(24, true)) *
			darwinTickNs()
		);
	}
}
