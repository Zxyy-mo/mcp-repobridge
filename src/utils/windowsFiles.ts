import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

type Options = { privateOwner?: boolean; singleLink?: boolean; flags?: number; createParents?: boolean };
const require = createRequire(import.meta.url);

function bindings() {
  const ffi: typeof import("koffi").default = require("koffi");
  const kernel = ffi.load("kernel32.dll");
  const adv = ffi.load("advapi32.dll");
  const open = kernel.func("intptr_t __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, intptr_t)");
  const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
  const info = kernel.func("int __stdcall GetFileInformationByHandle(intptr_t, void *)");
  const error = kernel.func("uint32 __stdcall GetLastError()");
  const driveType = kernel.func("uint32 __stdcall GetDriveTypeW(str16)");
  const mkdir = kernel.func("int __stdcall CreateDirectoryW(str16, void *)");
  const free = kernel.func("void * __stdcall LocalFree(void *)");
  const security = adv.func("uint32 __stdcall GetSecurityInfo(intptr_t, int, uint32, void *, void *, void *, void *, _Out_ void **)");
  const toString = adv.func("int __stdcall ConvertSecurityDescriptorToStringSecurityDescriptorW(void *, uint32, uint32, _Out_ void **, void *)");
  const fromString = adv.func("int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32, _Out_ void **, void *)");
  const sid = execFileSync(path.join(process.env.SystemRoot!, "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"],
    { windowsHide: true, timeout: 5000, encoding: "utf8" }).match(/"(S-1-[\d-]+)"\s*$/)?.[1];
  if (!sid) throw new Error("Cannot determine the Windows service user SID");
  const trusted = new Set([sid, "BA", "SY", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"]);
  const sd = [null];
  if (!fromString(`D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, 1, sd, null)) {
    throw new Error("Cannot construct a private directory ACL");
  }
  const sa = ffi.struct({ length: "uint32", descriptor: "void *", inherit: "int" });
  const attributes = Buffer.alloc(ffi.sizeof(sa));
  ffi.encode(attributes, sa, { length: attributes.length, descriptor: sd[0], inherit: 0 });
  // One immutable descriptor per process, shared by all newly created directories.
  return { ffi, open, close, info, error, driveType, mkdir, free, security, toString, trusted, attributes };
}

let api: ReturnType<typeof bindings> | undefined;
function win() { return api ??= bindings(); }

function checkAcl(handle: number | bigint, privateLeaf: boolean): void {
  const w = win();
  const sd = [null], text = [null];
  if (w.security(handle, 1, 5, null, null, null, null, sd)) throw new Error("Cannot read Windows owner/DACL");
  try {
    if (!w.toString(sd[0], 1, 5, text, null)) throw new Error("Invalid Windows security descriptor");
    const sddl = w.ffi.decode.string16(text[0]);
    const parts = /^O:(.+?)D:([A-Z]*)(.*)$/.exec(sddl);
    if (!parts || !w.trusted.has(parts[1]) || parts[2].includes("NO_ACCESS_CONTROL")) throw new Error("Unsafe Windows state owner/DACL");
    const aces = parts[3].match(/\([^()]*\)/g) ?? [];
    if (!aces.length || aces.join("") !== parts[3]) throw new Error("Unsupported Windows state DACL");
    for (const ace of aces) {
      const [type, flags, rights, , , trustee] = ace.slice(1, -1).split(";");
      if (type === "D" || (type === "A" && w.trusted.has(trustee))) continue;
      if (type !== "A") throw new Error("Unsupported Windows state ACE");
      if (!privateLeaf && flags.includes("IO")) continue;
      // Ancestors may be listable and allow creation of siblings (e.g. C:\).
      // No other principal may replace a child, redirect this directory or change its ACL.
      const harmless = /^(?:GR|GX|FR|FX|LC|RC)*$/.test(rights) ||
        (/^0x[\da-f]+$/i.test(rights) && !(Number(rights) & ~0x1200af));
      if (privateLeaf || !harmless) throw new Error("Windows state ACL grants access to another principal");
    }
  } finally {
    if (text[0]) w.free(text[0]);
    w.free(sd[0]);
  }
}

function segments(file: string) {
  const root = path.parse(file).root;
  const names = file.slice(root.length).split("\\").filter(Boolean);
  if (!/^[a-z]:\\$/i.test(root) || win().driveType(root) !== 3 || names.some(n =>
    /[:\x00-\x1f"<>|?*]|[. ]$|~\d/i.test(n) || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(n))) {
    throw new Error("A canonical path on a fixed local Windows drive is required");
  }
  return { root, names };
}

function pin(file: string, dir: boolean, acl: boolean, privateLeaf: boolean, singleLink = false) {
  const w = win();
  const h = w.open(file, 0x80 | (acl ? 0x20000 : 0), dir ? 1 : 7, null, 3, 0x02200000, 0);
  if (Number(h) === -1) {
    const code = w.error();
    throw Object.assign(new Error(`Cannot open Windows path (${code}): ${file}`), { code: code === 2 || code === 3 ? "ENOENT" : "EACCES" });
  }
  try {
    const meta = Buffer.alloc(52);
    if (!w.info(h, meta)) throw new Error("Cannot inspect open Windows path");
    const attr = meta.readUInt32LE();
    if ((attr & 0x440) || Boolean(attr & 0x10) !== dir || (singleLink && meta.readUInt32LE(40) !== 1)) {
      throw new Error("Windows reparse point, linked file or unexpected path type");
    }
    if (acl) checkAcl(h, privateLeaf);
    return { h, ino: (BigInt(meta.readUInt32LE(44)) << 32n) | BigInt(meta.readUInt32LE(48)), dev: BigInt(meta.readUInt32LE(28)) };
  } catch (e) { w.close(h); throw e; }
}

function directories(directory: string, create: boolean, acl: boolean) {
  const { root, names } = segments(directory);
  const w = win(), handles: Array<number | bigint> = [];
  const release = () => { for (const h of handles.reverse()) w.close(h); };
  try {
    let current = root;
    handles.push(pin(current, true, acl, acl && !names.length).h);
    for (const [i, name] of names.entries()) {
      current = path.join(current, name);
      if (create && !w.mkdir(current, acl ? w.attributes : null) && w.error() !== 183) {
        throw new Error(`Cannot create secure Windows directory: ${current}`);
      }
      handles.push(pin(current, true, acl, acl && i === names.length - 1).h);
    }
    return release;
  } catch (e) { release(); throw e; }
}

export function windowsDirectory(directory: string, create: boolean, acl: boolean): void {
  directories(directory, create, acl)();
}

function missing(e: unknown) { return (e as NodeJS.ErrnoException)?.code === "ENOENT"; }

export function windowsSafeFile(file: string, options: Options): boolean {
  try {
    segments(file);
    const release = directories(path.dirname(file), false, !!options.privateOwner);
    try { win().close(pin(file, false, !!options.privateOwner, !!options.privateOwner, options.singleLink).h); }
    finally { release(); }
    return true;
  } catch (e) { return missing(e); }
}

export async function windowsOpen(file: string, options: Options) {
  segments(file);
  const acl = !!options.privateOwner;
  const release = directories(path.dirname(file), !!options.createParents, acl);
  let leaf: ReturnType<typeof pin> | undefined;
  try {
    let flags = options.flags ?? constants.O_RDONLY;
    try { leaf = pin(file, false, acl, acl, options.singleLink); }
    catch (e) {
      if (!missing(e) || !(flags & constants.O_CREAT)) throw e;
      flags |= constants.O_EXCL;
    }
    const handle = await fs.open(file, flags & ~constants.O_TRUNC);
    try {
      leaf ??= pin(file, false, acl, acl, options.singleLink);
      const s = await handle.stat({ bigint: true });
      if (!s.isFile() || s.ino !== leaf.ino || s.dev !== leaf.dev || (options.singleLink && s.nlink !== 1n)) {
        throw new Error("Windows file identity changed while opening");
      }
      if (flags & constants.O_TRUNC) await handle.truncate();
      return handle;
    } catch (e) { await handle.close(); throw e; }
  } finally { if (leaf) win().close(leaf.h); release(); }
}
