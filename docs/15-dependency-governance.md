# Dependency maintenance

RepoBridge has four independent npm projects. Each commits its own manifest and
lockfile and uses exact versions for direct dependencies. From the repository
root, install the packages you use with their lockfiles.

```sh
npm ci
npm ci --prefix studio
npm ci --prefix relay
npm ci --prefix relay/console
```

The host runtime supports Node.js 22.18 or later on the 22.x line, 24.x, and
26.x. Use a current security-patched release in the chosen line for deployments.
On 2026-12-04 the Node.js release index listed 22.23.5, 24.23.0, and 26.14.0 as
the latest updates in those lines. CI uses Node.js 24.23.0 and its bundled npm
11.21.3. Use that npm release to regenerate lockfiles. In this update, npm
10.9.3 failed while calculating some peer dependency trees.
[Node.js release index](https://nodejs.org/dist/index.json) ·
[Node.js 24.23.0 archive](https://nodejs.org/en/download/archive/v24.23.0)

When updating a dependency, run `npm install --save-exact <package>@<version>`
with npm 11.21.3 in the affected project. To select that npm release from
another installed npm version, prefix the command with
`npm exec --yes --package=npm@11.21.3 --`. Keep the manifest and lockfile in the
same change.
The lockfile checker verifies the direct pins, official npm tarball URLs, and
SHA-512 integrity entries. GitHub Actions verifies the lockfiles and runs
`npm audit` for production and development dependencies. Audit jobs fail on a
high or critical advisory. Dependabot proposes weekly npm, Docker base image,
and GitHub Actions updates.

```sh
node scripts/check_dependency_locks.mjs
for package_dir in . studio relay relay/console; do
  (cd "$package_dir" && npm audit --audit-level=high && npm audit --omit=dev --audit-level=high) || exit 1
done
```

After changing dependency versions, build and type-check both frontends, build
and test the host runtime, and type-check and test the Relay Worker.

```sh
npm run build
npm test
npm run lint --prefix studio
npm run build:studio
npm run lint --prefix relay
npm test --prefix relay
npm run lint --prefix relay/console
npm run build --prefix relay/console
```

The Relay's stable Wrangler and Cloudflare Vitest plugin releases both
pin Miniflare 5.20261201.0-beta for local development, build, and test tooling.
The production-only Relay install contains Zod and omits that toolchain.
The current plugin requires Miniflare APIs unavailable in the latest stable
4.x release. The older test pool paired with stable Miniflare requires APIs
from Zod 3. The highest stable Zod 3 release is 3.25.76, and
CVE-2023-54404 affects versions below 4.6.6. Substituting patched Zod 4 causes
that test pool to fail at startup. The Relay lockfile also records
prerelease versions of unenv, web-streams-polyfill, and youch selected by
the upstream Cloudflare tooling. These are development dependencies.
[Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) ·
[Wrangler registry metadata](https://registry.npmjs.org/wrangler/4.171.0)
[Cloudflare Vitest plugin registry metadata](https://registry.npmjs.org/@cloudflare%2fvitest-plugin/1.10.3)

The sandbox Dockerfile pins the Node Trixie slim image by OCI index digest for
Linux amd64 and arm64. It applies Debian package updates during the build and
installs a pinned npm CLI. Update the tag and digest together when Node ships
a security release. To test a rebuild under a separate local tag, use the
Docker integration tests with that image.

```sh
docker build --no-cache -f docker/Dockerfile.sandbox -t repobridge-sandbox:verify docker
RUN_E2E=1 REPOBRIDGE_TEST_SANDBOX_IMAGE=repobridge-sandbox:verify npm test
```

The npm audit covers the four project dependency trees. Scan the built image
separately for Debian packages and libraries bundled with its tools. Check
Node.js upstream security notices for the runtime itself.
[Docker Official Image index](https://github.com/docker-library/repo-info/blob/master/repos/node/remote/22.23.5-trixie-slim.md) · [Node.js security notices](https://nodejs.org/en/security/)

```sh
trivy image --scanners vuln --severity HIGH,CRITICAL --exit-code 1 repobridge-sandbox:verify
```

On 2026-12-04 all four npm projects reported zero advisories, both with and
without development dependencies. Trivy reported zero critical findings and
42 distinct high-severity CVEs on each sandbox image architecture, amd64 and
arm64. The findings are in Debian packages and `tar` bundled with the npm CLI.
The image result still exceeds the high-severity threshold. Track Debian fixes
and the npm CLI's bundled dependency updates.
[Debian security tracker](https://security-tracker.debian.org/tracker/status/release/stable) · [npm CLI upstream issue](https://github.com/npm/cli/issues/10404)
