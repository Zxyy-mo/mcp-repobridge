"""Descriptor-relative file operations for RepoBridge's direct edit mode.

Only the local runtime invokes this helper. JSON on stdin contains data, never
Python expressions, program names or shell syntax.
"""

import base64
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import sqlite3
import stat
import sys
import time
import unicodedata
import uuid
from contextlib import contextmanager

MAX_FILE = 1024 * 1024
MAX_TOTAL = 8 * MAX_FILE
MAX_CHANGES = 64
TEMP_PREFIX = ".repobridge-edit-"
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
LIBC = ctypes.CDLL(None, use_errno=True)
RENAME_EXCLUSIVE = LIBC.renameatx_np if sys.platform == "darwin" else LIBC.renameat2
RENAME_EXCLUSIVE.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
RENAME_EXCLUSIVE.restype = ctypes.c_int


def rename_exclusive(fd, source, destination):
    # RENAME_EXCL on Darwin, RENAME_NOREPLACE on Linux.
    option = 4 if sys.platform == "darwin" else 1
    if RENAME_EXCLUSIVE(fd, os.fsencode(source), fd, os.fsencode(destination), option):
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number))



class EditError(Exception):
    def __init__(self, code, message, path=None):
        super().__init__(message)
        self.result = {"code": code, "message": message, "path": path}


def conflict(path):
    return EditError("EDIT_CONFLICT", f"Workspace file changed: {path}", path)


def digest(content):
    return hashlib.sha256(content).hexdigest()


def identity(info):
    return info.st_dev, info.st_ino


def mount(fd):
    info = os.fstat(fd)
    if sys.platform == "linux":
        with open(f"/proc/self/fdinfo/{fd}", encoding="utf-8") as stream:
            for line in stream:
                if line.startswith("mnt_id:"):
                    return info.st_dev, int(line.split()[1])
        raise EditError("EDIT_UNAVAILABLE", "Unable to verify filesystem mount")
    return info.st_dev


def alias(name):
    return unicodedata.normalize("NFD", name).casefold()


class Workspace:
    def __init__(self, root, blocked_dirs, blocked_files, env_file_names):
        self.path = root
        self.blocked_dirs = set(blocked_dirs)
        self.blocked_files = set(blocked_files)
        self.env_file_names = tuple(env_file_names)
        self.env_prefixes = tuple(base + "." for base in env_file_names)
        self.fd = os.open(os.sep, DIR_FLAGS)
        try:
            for segment in root.split(os.sep)[1:]:
                if not segment:
                    continue
                child = os.open(segment, DIR_FLAGS, dir_fd=self.fd)
                os.close(self.fd)
                self.fd = child
            self.identity = identity(os.fstat(self.fd))
            self.mount = mount(self.fd)
        except BaseException:
            os.close(self.fd)
            raise

    def parts(self, relative, directory=False):
        parts = relative.split("/")
        if len(parts) > 64 or any(
            not part or part in {".", ".."} or len(os.fsencode(part)) > 255 or
            any(ord(c) < 32 or ord(c) == 127 or c in "\\:" for c in part)
            for part in parts
        ):
            raise EditError("EDIT_PATH_DENIED", "Expected a portable workspace relative path")
        for index, part in enumerate(parts):
            name = alias(part)
            if name in self.blocked_dirs or name in self.env_file_names or name.startswith(self.env_prefixes) or name.startswith(TEMP_PREFIX):
                raise EditError("EDIT_PATH_DENIED", "Protected workspace path", relative)
            if not directory and index == len(parts) - 1 and name in self.blocked_files:
                raise EditError("EDIT_PATH_DENIED", "Protected workspace file", relative)
        return parts

    def check_root(self):
        current = Workspace(self.path, (), (), ())
        try:
            if current.identity != self.identity or current.mount != self.mount:
                raise EditError("EDIT_ROOT_CHANGED", "The authorized workspace directory changed")
        finally:
            os.close(current.fd)

    @contextmanager
    def parent(self, relative, record_directory=None, directory=False):
        parts = self.parts(relative, directory)
        fd = os.dup(self.fd)
        try:
            for index, part in enumerate(parts[:-1]):
                try:
                    child = os.open(part, DIR_FLAGS, dir_fd=fd)
                except FileNotFoundError:
                    if record_directory is None:
                        raise
                    self.create_parent(fd, part, "/".join(parts[:index + 1]), record_directory)
                    child = os.open(part, DIR_FLAGS, dir_fd=fd)
                os.close(fd)
                fd = child
                if mount(fd) != self.mount:
                    raise EditError("EDIT_PATH_DENIED", "Nested mount is outside the workspace boundary", relative)
            yield fd, parts[-1]
        finally:
            os.close(fd)

    def create_parent(self, fd, name, relative, record_directory):
        self.check_parent(relative, fd, directory=True)
        directory = {"path": relative, "stage": TEMP_PREFIX + uuid.uuid4().hex, "identity": None}
        record_directory(directory)
        stage = directory["stage"]
        os.mkdir(stage, 0o755, dir_fd=fd)
        try:
            # Record the identity before publishing the directory at its public path.
            directory["identity"] = identity(os.stat(stage, dir_fd=fd, follow_symlinks=False))
            record_directory(directory)
            self.check_parent(relative, fd, directory=True)
            try:
                rename_exclusive(fd, stage, name)
            except FileExistsError:
                # Preserve a directory that appeared independently after the initial lookup.
                self.remove_parent_entry(fd, stage, relative, directory["identity"])
        finally:
            os.fsync(fd)

    def remove_parent_entry(self, fd, name, relative, expected_identity):
        try:
            child = os.open(name, DIR_FLAGS, dir_fd=fd)
        except FileNotFoundError:
            return False
        try:
            if identity(os.fstat(child)) != expected_identity or mount(child) != self.mount:
                return False
            self.check_parent(relative, fd, directory=True)
            if identity(os.stat(name, dir_fd=fd, follow_symlinks=False)) != expected_identity:
                return False
            os.rmdir(name, dir_fd=fd)
            return True
        finally:
            os.close(child)

    def recover_parent(self, directory):
        relative = directory["path"]
        try:
            with self.parent(relative, directory=True) as (fd, name):
                expected = directory["identity"]
                if expected is None:
                    # Creation may have stopped before the staging inode was recorded.
                    try:
                        os.stat(directory["stage"], dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        return
                    raise conflict(relative)
                expected = tuple(expected)
                self.remove_parent_entry(fd, directory["stage"], relative, expected)
                self.remove_parent_entry(fd, name, relative, expected)
                os.fsync(fd)
        except FileNotFoundError:
            pass

    def read_at(self, fd, name, relative):
        try:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise EditError("EDIT_PATH_DENIED", "Expected a regular file with one link", relative)
            with os.fdopen(os.open(name, FILE_FLAGS, dir_fd=fd), "rb") as stream:
                start = os.fstat(stream.fileno())
                if (identity(start) != identity(info) or not stat.S_ISREG(start.st_mode) or
                        start.st_nlink != 1 or mount(stream.fileno()) != self.mount):
                    raise conflict(relative)
                if start.st_size > MAX_FILE:
                    raise EditError("EDIT_LIMIT", "File exceeds the 1 MiB edit limit", relative)
                content = stream.read(MAX_FILE + 1)
                end = os.fstat(stream.fileno())
                if (len(content) > MAX_FILE or len(content) != end.st_size or
                        start.st_ctime_ns != end.st_ctime_ns or start.st_mtime_ns != end.st_mtime_ns):
                    raise conflict(relative)
            return {"bytes": base64.b64encode(content).decode("ascii"),
                    "sha256": digest(content), "mode": stat.S_IMODE(info.st_mode) & 0o777}
        except FileNotFoundError:
            return None

    def read(self, relative):
        try:
            with self.parent(relative) as (fd, name):
                return self.read_at(fd, name, relative)
        except FileNotFoundError:
            return None
        except OSError as error:
            if error.errno in (errno.ENOTDIR, errno.ELOOP):
                raise EditError("EDIT_PATH_DENIED", "Unsafe workspace path", relative) from error
            raise

    def check_parent(self, relative, fd, directory=False):
        self.check_root()
        with self.parent(relative, directory=directory) as (current, _):
            if identity(os.fstat(current)) != identity(os.fstat(fd)):
                raise conflict(relative)

    def publish(self, intent, expected, desired, temporary=None, record_directory=None):
        relative = intent["path"]
        self.check_root()
        if os.getppid() != OWNER_PID:
            raise EditError("EDIT_DISABLED", "The workspace runtime has stopped")
        if expected is None and desired is None:
            return
        create_parent = record_directory if desired is not None and expected is None else None
        with self.parent(relative, record_directory=create_parent) as (fd, name):
            self.check_parent(relative, fd)
            if self.read_at(fd, name, relative) != expected:
                raise conflict(relative)
            if desired is None:
                os.unlink(name, dir_fd=fd)
            else:
                temporary = temporary or (TEMP_PREFIX + uuid.uuid4().hex)
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                try:
                    with os.fdopen(os.open(temporary, flags, 0o600, dir_fd=fd), "wb") as stream:
                        stream.write(base64.b64decode(desired["bytes"]))
                        stream.flush()
                        os.fchmod(stream.fileno(), desired["mode"])
                        os.fsync(stream.fileno())
                    self.check_parent(relative, fd)
                    if self.read_at(fd, name, relative) != expected:
                        raise conflict(relative)
                    if expected is None:
                        rename_exclusive(fd, temporary, name)
                    else:
                        os.replace(temporary, name, src_dir_fd=fd, dst_dir_fd=fd)
                finally:
                    try:
                        os.unlink(temporary, dir_fd=fd)
                    except FileNotFoundError:
                        pass
            os.fsync(fd)


def image(content, mode=0o644):
    if len(content) > MAX_FILE:
        raise EditError("EDIT_LIMIT", "File exceeds the 1 MiB edit limit")
    return {"bytes": base64.b64encode(content).decode("ascii"), "sha256": digest(content), "mode": mode}


def prepare(workspace, operations):
    intents = []
    seen = set()
    budget = 0

    def take(relative):
        workspace.parts(relative)
        key = alias(relative)
        if any(key == other or key.startswith(other + "/") or other.startswith(key + "/") for other in seen):
            raise EditError("EDIT_OVERLAP", "Batch contains overlapping file paths", relative)
        seen.add(key)
        return workspace.read(relative)

    def add(relative, before, after):
        nonlocal budget
        if before == after:
            return
        budget += sum(len(value["bytes"]) for value in (before, after) if value)
        if len(intents) >= MAX_CHANGES or budget > MAX_TOTAL:
            raise EditError("EDIT_LIMIT", "Batch exceeds the workspace edit budget")
        intents.append({"path": relative, "before": before, "after": after})

    for operation in operations:
        relative = operation["path"]
        kind = operation["action"]
        before = take(relative)
        expected = operation.get("sha256")
        if (before["sha256"] if before else None) != expected:
            raise conflict(relative)
        if kind == "move":
            target = operation["to"]
            if take(target) is not None:
                raise conflict(target)
            add(target, None, before)
            add(relative, before, None)
        elif kind == "delete":
            add(relative, before, None)
        elif kind in {"create", "replace", "save_output"}:
            content = (base64.b64decode(operation["bytes"], validate=True) if kind == "save_output"
                       else operation["content"].encode("utf-8"))
            add(relative, before, image(content, before["mode"] if before else 0o644))
        else:
            try:
                content = base64.b64decode(before["bytes"]).decode("utf-8")
            except UnicodeDecodeError as error:
                raise EditError("EDIT_ENCODING", "Text edit requires UTF-8", relative) from error
            for replacement in operation["edits"]:
                old = replacement["oldText"]
                index = content.find(old)
                if index < 0 or content.find(old, index + 1) >= 0:
                    raise EditError("EDIT_MATCH", "Old text must match exactly once", relative)
                content = content[:index] + replacement["newText"] + content[index + len(old):]
                if len(content) > MAX_FILE:
                    raise EditError("EDIT_LIMIT", "File exceeds the 1 MiB edit limit", relative)
            add(relative, before, image(content.encode("utf-8"), before["mode"]))
    return intents


def metadata(record):
    return {"changeId": record["id"], "createdAt": record["time"], "status": record["status"],
            "changes": [{"path": item["path"],
                         "action": "delete" if item["after"] is None else "create" if item["before"] is None else "modify",
                         "sha256": item["after"]["sha256"] if item["after"] else None}
                        for item in record["intents"]],
            **({"conflicts": record["conflicts"]} if record.get("conflicts") else {})}


class Journal:
    def __init__(self, state, workspace):
        self.workspace = workspace
        self.db = sqlite3.connect(os.path.join(state, "changes.sqlite3"))
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS changes (id TEXT PRIMARY KEY, time INTEGER, record TEXT NOT NULL)")

    def save(self, record):
        self.db.execute("INSERT OR REPLACE INTO changes VALUES (?, ?, ?)",
                        (record["id"], record["time"], json.dumps(record, ensure_ascii=True)))
        self.db.commit()

    def get(self, change_id):
        row = self.db.execute("SELECT record FROM changes WHERE id = ?", (change_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def trim(self):
        cutoff = int(time.time()) - 7 * 86400
        self.db.execute("DELETE FROM changes WHERE time < ?", (cutoff,))
        self.db.execute("DELETE FROM changes WHERE id IN (SELECT id FROM changes ORDER BY rowid DESC LIMIT -1 OFFSET 32)")
        self.db.commit()

    def recover(self, record):
        failed = []
        directories = record.get("directories", [])
        if tuple(record["root"]) != self.workspace.identity:
            failed = [item["path"] for item in record["intents"][:record["started"]]]
            failed.extend(directory["path"] for directory in directories)
        else:
            for item in reversed(record["intents"][:record["started"]]):
                relative = item["path"]
                try:
                    try:
                        with self.workspace.parent(relative) as (fd, _):
                            self.workspace.check_parent(relative, fd)
                            os.unlink(item["temporary"], dir_fd=fd)
                    except FileNotFoundError:
                        pass
                    current = self.workspace.read(relative)
                    if current == item["before"]:
                        continue
                    if current != item["after"]:
                        raise conflict(relative)
                    self.workspace.publish(item, current, item["before"])
                except (OSError, EditError):
                    failed.append(relative)
            for directory in reversed(directories):
                try:
                    self.workspace.recover_parent(directory)
                except (OSError, EditError):
                    if directory["path"] not in failed:
                        failed.append(directory["path"])
        record.update(status="interrupted" if failed else "rolled_back", conflicts=failed)
        self.save(record)

    def pending(self):
        rows = self.db.execute("SELECT record FROM changes WHERE json_extract(record, '$.status') = 'publishing'").fetchall()
        for row in rows:
            record = json.loads(row[0])
            if record["status"] == "publishing":
                self.recover(record)

    def apply(self, change_id, fingerprint, intents):
        for item in intents:
            item["temporary"] = TEMP_PREFIX + uuid.uuid4().hex
        record = {"id": change_id, "fingerprint": fingerprint, "intents": intents,
                  "root": self.workspace.identity, "time": int(time.time()),
                  "started": 0, "status": "publishing", "directories": []}
        self.save(record)

        def record_directory(directory):
            if directory["identity"] is None:
                record["directories"].append(directory)
            self.save(record)

        try:
            for index, item in enumerate(intents):
                record["started"] = index + 1
                self.save(record)
                self.workspace.publish(item, item["before"], item["after"], item["temporary"], record_directory)
        except (OSError, EditError) as error:
            self.recover(record)
            if record.get("conflicts"):
                return metadata(record)
            raise error
        record["status"] = "applied"
        self.save(record)
        self.trim()
        return metadata(record)


def copy_snapshot(workspace, request):
    target = request["snapshot"]
    entries = 0
    copied_bytes = 0

    def walk(parent, path_parts, destination):
        nonlocal entries, copied_bytes
        for name in os.listdir(parent):
            entries += 1
            if entries > request["maxEntries"]:
                raise EditError("EDIT_LIMIT", "Workspace snapshot exceeds the entry limit")
            relative = "/".join([*path_parts, name])
            try:
                workspace.parts(relative)
            except EditError:
                continue
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            dest = os.path.join(destination, name)
            if stat.S_ISDIR(info.st_mode):
                child = os.open(name, DIR_FLAGS, dir_fd=parent)
                try:
                    if mount(child) != workspace.mount:
                        continue
                    if identity(os.fstat(child)) != identity(info):
                        raise conflict(relative)
                    os.mkdir(dest)
                    os.chmod(dest, 0o777)
                    walk(child, [*path_parts, name], dest)
                finally:
                    os.close(child)
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                with os.fdopen(os.open(name, FILE_FLAGS, dir_fd=parent), "rb") as source:
                    started = os.fstat(source.fileno())
                    if mount(source.fileno()) != workspace.mount:
                        continue
                    if identity(started) != identity(info) or not stat.S_ISREG(started.st_mode) or started.st_nlink != 1:
                        raise conflict(relative)
                    count = 0
                    with open(dest, "xb") as output:
                        while True:
                            chunk = source.read(64 * 1024)
                            if not chunk:
                                break
                            copied_bytes += len(chunk)
                            count += len(chunk)
                            if copied_bytes > request["maxBytes"]:
                                raise EditError("EDIT_LIMIT", "Workspace snapshot exceeds the byte limit")
                            output.write(chunk)
                    ended = os.fstat(source.fileno())
                    if started.st_ctime_ns != ended.st_ctime_ns or ended.st_size != count:
                        raise conflict(relative)
                os.chmod(dest, 0o666 | (info.st_mode & 0o111))

    walk(workspace.fd, [], target)
    workspace.check_root()
    return {}


def scan_outputs(snapshot, paths, previous=None):
    normalized = sorted(alias(relative) for relative in paths)
    for index, name in enumerate(normalized):
        if any(name == earlier or name.startswith(earlier + "/") for earlier in normalized[:index]):
            raise EditError("EDIT_OVERLAP", "Command output paths must not overlap", name)
    outputs = {}
    visited = 0
    budget = 0

    def walk(parent, name, relative):
        nonlocal visited, budget
        visited += 1
        if visited > 4096:
            raise EditError("EDIT_LIMIT", "Too many entries in command output paths")
        try:
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            return
        if stat.S_ISDIR(info.st_mode):
            fd = os.open(name, DIR_FLAGS, dir_fd=parent)
            try:
                if mount(fd) != snapshot.mount or len(relative.split("/")) >= 64:
                    raise EditError("EDIT_PATH_DENIED", "Unsafe command output directory", relative)
                for entry in os.listdir(fd):
                    child = relative + "/" + entry
                    try:
                        snapshot.parts(child)
                    except EditError:
                        continue
                    walk(fd, entry, child)
            finally:
                os.close(fd)
        else:
            item = snapshot.read_at(parent, name, relative)
            if item is not None:
                if previous is None:
                    outputs[relative] = item["sha256"]
                else:
                    if previous.get(relative) != item["sha256"]:
                        budget += len(item["bytes"])
                        if budget > MAX_TOTAL or len(outputs) >= MAX_CHANGES:
                            raise EditError("EDIT_LIMIT", "Command output exceeds the write budget")
                        outputs[relative] = item["bytes"]
                    previous.pop(relative, None)

    for relative in paths:
        snapshot.parts(relative)
        try:
            with snapshot.parent(relative) as (fd, name):
                walk(fd, name, relative)
        except FileNotFoundError:
            continue
    return outputs


def output_operations(workspace, request):
    snapshot = Workspace(request["snapshot"], workspace.blocked_dirs, workspace.blocked_files, workspace.env_file_names)
    try:
        initial = request["baseline"]
        deleted = dict(initial)
        changed = scan_outputs(snapshot, request["paths"], deleted)
        return [
            {"path": name, "action": "save_output", "bytes": content, "sha256": initial.get(name)}
            for name, content in changed.items()
        ] + [
            {"path": name, "action": "delete", "sha256": sha} for name, sha in deleted.items()
        ]
    finally:
        os.close(snapshot.fd)


def run(request):
    workspace = Workspace(request["root"], request["blockedDirs"], request["blockedFiles"], request["envFileNames"])
    try:
        if tuple(map(int, request["identity"])) != workspace.identity:
            raise EditError("EDIT_ROOT_CHANGED", "The authorized workspace directory changed")
        os.umask(0o077)
        lock_path = os.path.join(request["state"], "edit.lock")
        lock = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            journal = Journal(request["state"], workspace)
            try:
                if request["action"] != "list":
                    journal.pending()
                if request["action"] == "snapshot":
                    copy_snapshot(workspace, request)
                    if not request["paths"]:
                        return {"baseline": {}}
                    snapshot = Workspace(request["snapshot"], workspace.blocked_dirs, workspace.blocked_files, workspace.env_file_names)
                    try:
                        return {"baseline": scan_outputs(snapshot, request["paths"])}
                    finally:
                        os.close(snapshot.fd)
                if request["action"] == "recover":
                    return {}
                if request["action"] == "list":
                    records = [json.loads(row[0]) for row in journal.db.execute(
                        "SELECT record FROM changes ORDER BY rowid DESC LIMIT 32")]
                    return {"history": [metadata(record) for record in records]}
                if request["action"] == "detail":
                    record = journal.get(request["changeId"])
                    if not record:
                        raise EditError("EDIT_NOT_FOUND", "Change record is unavailable")
                    files = []
                    for item in record["intents"]:
                        preview = {"path": item["path"]}
                        for side in ("before", "after"):
                            value = item[side]
                            data = base64.b64decode(value["bytes"][:8192]) if value else b""
                            preview[side] = data.decode("utf-8", errors="replace") if value and b"\0" not in data else None
                            preview[side + "Truncated"] = bool(value and len(value["bytes"]) > 8192)
                        files.append(preview)
                    return {"change": metadata(record), "files": files}
                existing = journal.get(request["operationId"])
                if existing:
                    if existing["fingerprint"] != request["fingerprint"]:
                        raise EditError("EDIT_ID_REUSED", "operationId already names a different request")
                    return metadata(existing)
                if request["action"] == "undo":
                    base = journal.get(request["changeId"])
                    if not base or base["status"] != "applied" or tuple(base["root"]) != workspace.identity:
                        raise EditError("EDIT_NOT_FOUND", "Change is unavailable for undo")
                    intents = [{"path": item["path"], "before": item["after"], "after": item["before"]}
                               for item in reversed(base["intents"])]
                    for item in intents:
                        if workspace.read(item["path"]) != item["before"]:
                            raise conflict(item["path"])
                else:
                    operations = (output_operations(workspace, request) if request["action"] == "publish_snapshot"
                                  else request["operations"])
                    intents = prepare(workspace, operations)
                return journal.apply(request["operationId"], request["fingerprint"], intents)
            finally:
                journal.db.close()
        finally:
            os.close(lock)
    finally:
        os.close(workspace.fd)


OWNER_PID = 0


if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        OWNER_PID = request["ownerPid"]
        if os.getppid() != OWNER_PID:
            raise EditError("EDIT_DISABLED", "The workspace runtime has stopped")
        result = {"data": run(request)}
    except EditError as error:
        result = {"error": error.result}
    except (OSError, sqlite3.Error, UnicodeError) as error:
        result = {"error": {"code": "EDIT_IO", "message": "Workspace or edit history is unavailable",
                            "details": type(error).__name__}}
    print(json.dumps(result, ensure_ascii=True))
