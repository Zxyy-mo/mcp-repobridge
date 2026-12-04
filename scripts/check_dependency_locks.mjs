import { readFileSync } from "node:fs";
import path from "node:path";

const registry = "https://registry.npmjs.org";
const exactStableVersion = /^\d+\.\d+\.\d+$/;
const allowedDirectories = [".", "studio", "relay", "relay/console"];
const directories = process.argv.slice(2);
let errors = 0;

function reportError(directory, message) {
  console.error(`${directory}: ${message}`);
  errors++;
}

for (const directory of directories.length ? directories : allowedDirectories) {
  if (!allowedDirectories.includes(directory)) {
    reportError(directory, "unknown npm package directory");
    continue;
  }

  const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(path.join(directory, "package-lock.json"), "utf8"));
  if (lock.lockfileVersion !== 3 || !lock.packages?.[""]) {
    reportError(directory, "expected an npm v3 lockfile with a project entry");
    continue;
  }

  const project = lock.packages[""];
  for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const versions = { ...project[group], ...manifest[group] };
    for (const name of Object.keys(versions)) {
      const declared = manifest[group]?.[name] ?? "";
      if (!exactStableVersion.test(declared)) {
        reportError(directory, `${name} in ${group} requires an exact stable version`);
      }
      if (project[group]?.[name] !== declared || lock.packages[`node_modules/${name}`]?.version !== declared) {
        reportError(directory, `${name} in ${group} must match the version in package-lock.json`);
      }
    }
  }

  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!location || entry.inBundle === true) continue;
    if (!entry.resolved?.startsWith(`${registry}/`) || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity ?? "")) {
      reportError(directory, `${location} requires an official npm registry URL and SHA-512 integrity`);
    }
  }
}

if (errors > 0) process.exitCode = 1;
