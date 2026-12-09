import { constants, lstatSync, type Stats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { windowsDirectory, windowsOpen, windowsSafeFile } from "./windowsFiles.js";

// Darwin's fcntl.h defines this flag, which rejects symlinks in every segment.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

type DirectoryOptions = { root?: string; privateOwner?: boolean };
type FilePathOptions = DirectoryOptions & { singleLink?: boolean };
type OpenOptions = FilePathOptions & { flags?: number; mode?: number; createParents?: boolean };

export function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function absolutePath(filePath: string, { root }: DirectoryOptions): string {
  const target = path.resolve(filePath);
  if (root !== undefined) {
    const relative = path.relative(root, target);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error("Path is outside the allowed directory");
    }
  }
  return target;
}

function pathSegments(target: string): { anchor: string; segments: string[] } {
  const anchor = path.parse(target).root;
  return { anchor, segments: target.slice(anchor.length).split(path.sep).filter(Boolean) };
}

function checkDirectory(stat: Stats, options: DirectoryOptions): void {
  const trustedOwner = stat.uid === 0 || stat.uid === process.getuid?.();
  const protectedEntries = (stat.mode & 0o022) === 0 || (stat.mode & 0o1000) !== 0;
  if (!stat.isDirectory() || (options.privateOwner && (!trustedOwner || !protectedEntries))) {
    throw Object.assign(new Error("Unsafe parent directory"), { code: "ENOTDIR" });
  }
}

function checkRegularFile(stat: Stats, options: FilePathOptions): void {
  const privateFile = stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
  if (!stat.isFile() || (options.singleLink && stat.nlink !== 1) || (options.privateOwner && !privateFile)) {
    throw Object.assign(new Error("Expected a regular file"), { code: "EINVAL" });
  }
}

export function isSafeRegularFilePath(filePath: string, options: FilePathOptions = {}): boolean {
  if (process.platform === "win32") return windowsSafeFile(absolutePath(filePath, options), options);
  if (process.platform !== "darwin" && process.platform !== "linux") return false;
  try {
    const { anchor, segments } = pathSegments(absolutePath(filePath, options));
    const name = segments.pop();
    if (!name) return false;
    let cursor = anchor;
    for (const segment of segments) {
      cursor = path.join(cursor, segment);
      checkDirectory(lstatSync(cursor), options);
    }
    checkRegularFile(lstatSync(path.join(cursor, name)), options);
    return true;
  } catch (error) {
    return isMissingFile(error);
  }
}

async function createDirectory(directory: string): Promise<void> {
  try {
    await fs.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function withDirectory<T>(
  directory: string,
  create: boolean,
  options: DirectoryOptions,
  use: (verifiedPath: string) => Promise<T>
): Promise<T> {
  const { anchor, segments } = pathSegments(directory);
  if (process.platform === "darwin") {
    let cursor = anchor;
    for (const segment of segments) {
      cursor = path.join(cursor, segment);
      if (create) await createDirectory(cursor);
      const handle = await fs.open(cursor, constants.O_RDONLY | constants.O_DIRECTORY | DARWIN_O_NOFOLLOW_ANY);
      try {
        if (options.privateOwner) checkDirectory(await handle.stat(), options);
      } finally {
        await handle.close();
      }
    }
    return use(directory);
  }
  if (process.platform !== "linux") throw new Error("Secure file access is unavailable on this platform");

  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let parent = await fs.open(anchor, flags);
  // Linux procfs exposes each held directory descriptor as an anchored pathname.
  // Opening one component at a time prevents a parent rename from redirecting the open.
  try {
    for (const segment of segments) {
      const childPath = `/proc/self/fd/${parent.fd}/${segment}`;
      if (create) await createDirectory(childPath);
      const child: FileHandle = await fs.open(childPath, flags);
      const previous = parent;
      parent = child;
      await previous.close();
      if (options.privateOwner) checkDirectory(await parent.stat(), options);
    }
    return await use(`/proc/self/fd/${parent.fd}`);
  } finally {
    await parent.close();
  }
}

export async function ensureSafeDirectory(directory: string, options: DirectoryOptions = {}): Promise<void> {
  if (process.platform === "win32") return windowsDirectory(absolutePath(directory, options), true, !!options.privateOwner);
  await withDirectory(absolutePath(directory, options), true, options, async () => undefined);
}

export async function openRegularFile(filePath: string, options: OpenOptions = {}): Promise<FileHandle> {
  const target = absolutePath(filePath, options);
  if (process.platform === "win32") return windowsOpen(target, options);
  const flags = options.flags ?? constants.O_RDONLY;
  const noFollow = process.platform === "darwin" ? DARWIN_O_NOFOLLOW_ANY : constants.O_NOFOLLOW;
  return withDirectory(path.dirname(target), options.createParents ?? false, options, async (parent) => {
    const leaf = path.join(parent, path.basename(target));
    try {
      checkRegularFile(await fs.lstat(leaf), options);
    } catch (error) {
      if (!isMissingFile(error) || !(flags & constants.O_CREAT)) throw error;
    }
    const handle = await fs.open(leaf, (flags & ~constants.O_TRUNC) | noFollow | constants.O_NONBLOCK, options.mode ?? 0o600);
    try {
      checkRegularFile(await handle.stat(), options);
      if (flags & constants.O_TRUNC) await handle.truncate();
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  });
}

export async function readBoundedFile(handle: FileHandle, maxBytes: number, position = 0): Promise<Buffer> {
  const buffer = Buffer.alloc(maxBytes);
  let total = 0;
  while (total < maxBytes) {
    const { bytesRead } = await handle.read(buffer, total, maxBytes - total, position + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
}
