import { createRequire } from "node:module";

// The launcher waits for IPC before spawning its first child. Assign it to
// the job first so even grandchildren that outlive the adapter are contained.
export function ownWindowsTree(pid: number): () => void {
  const ffi: typeof import("koffi").default = createRequire(import.meta.url)("koffi");
  const k = ffi.load("kernel32.dll");
  const create = k.func("intptr_t __stdcall CreateJobObjectW(void *, void *)");
  const set = k.func("int __stdcall SetInformationJobObject(intptr_t, int, void *, uint32)");
  const open = k.func("intptr_t __stdcall OpenProcess(uint32, int, uint32)");
  const assign = k.func("int __stdcall AssignProcessToJobObject(intptr_t, intptr_t)");
  const close = k.func("int __stdcall CloseHandle(intptr_t)");
  const job = create(null, null);
  if (!job) throw new Error("Cannot create a Windows process job");
  try {
    const limits = Buffer.alloc(process.arch === "ia32" ? 112 : 144);
    limits.writeUInt32LE(0x2000, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!set(job, 9, limits, limits.length)) throw new Error("Cannot set Windows job termination policy");
    const proc = open(0x101, 0, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
    if (!proc) throw new Error("Cannot open agent launcher");
    try { if (!assign(job, proc)) throw new Error("Cannot contain agent launcher in its Windows job"); }
    finally { close(proc); }
    let closed = false;
    return () => { if (!closed) { closed = true; close(job); } };
  } catch (e) { close(job); throw e; }
}
