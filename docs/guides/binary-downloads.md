---
id: binary-downloads
title: 'MongoDB Binary Downloads'
---

This guide explains how to select a MongoDB binary version reliably and cache
downloaded binaries in CI.

## Select a version

`mongodb-memory-server` uses a default MongoDB version that depends on the
`mongodb-memory-server-core` version. See the
[version table and upgrade policy](./mongodb-server-versions.md) before changing
the default.

Set [`MONGOMS_VERSION`](../api/config-options.md#version) (or the `version`
package.json option) to select a different release:

```bash
MONGOMS_VERSION=8.2.6 npm test
```

For reproducible test environments, prefer a full MongoDB release version such
as `8.2.6` over a moving `vX.X-latest` value. Before upgrading, check the
[MongoDB release archive](https://www.mongodb.com/download-center/community/releases/archive)
and the [supported systems](./supported-systems.md) guide for the runner's
platform, architecture, and Linux distribution. If distribution detection
needs to be overridden, use [`MONGOMS_DISTRO`](../api/config-options.md#distro).

`MONGOMS_VERSION` has no effect when
[`MONGOMS_ARCHIVE_NAME`](../api/config-options.md#archive_name) or
[`MONGOMS_DOWNLOAD_URL`](../api/config-options.md#download_url) is set. In those
cases, include the archive name or URL when choosing a cache key.

Using [`MONGOMS_SYSTEM_BINARY`](../api/config-options.md#system_binary) avoids
downloading a MongoDB binary altogether, but requires an existing binary.

## Cache binaries in GitHub Actions

Installing `mongodb-memory-server` or running it for the first time on a clean
CI runner downloads and extracts the MongoDB binary. Cache the download
directory to avoid repeating that work on every run. Set
[`MONGOMS_DOWNLOAD_DIR`](../api/config-options.md#download_dir) explicitly so
the cache path and the directory used by `mongodb-memory-server` stay in sync:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    env:
      MONGOMS_VERSION: "8.2.6"
      MONGOMS_DOWNLOAD_DIR: ${{ runner.temp }}/mongodb-binaries
    steps:
      - uses: actions/checkout@v4

      - name: Cache MongoDB binaries
        uses: actions/cache@v4
        with:
          path: ${{ env.MONGOMS_DOWNLOAD_DIR }}
          key: mongodb-${{ runner.os }}-${{ runner.arch }}-${{ env.MONGOMS_VERSION }}-${{ hashFiles('package-lock.json', 'package.json', '**/globalSetup.*') }}
          restore-keys: |
            mongodb-${{ runner.os }}-${{ runner.arch }}-${{ env.MONGOMS_VERSION }}-

      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm

      - run: npm ci
      - run: npm test
```

Adjust the setup-node and install commands for the project's package manager
and lockfile.

### Cache keys

The cache key should distinguish at least the operating system, architecture,
and `mongodb-memory-server` dependency version, usually through the lockfile
hash. Include the MongoDB version only when it is explicitly set, for example
with `MONGOMS_VERSION`; otherwise the dependency version determines the default.

Include every file that can set the MongoDB version in `hashFiles()`, such as
`package.json` or a test `globalSetup` script. The example above includes
`package.json` and `**/globalSetup.*`; replace or extend these patterns for the
project. If the version is set through workflow environment variables or matrix
values instead, include those values in the key. When a test matrix uses
different `MONGOMS_DISTRO`, `MONGOMS_ARCHIVE_NAME`, or `MONGOMS_DOWNLOAD_URL`
values, include those values in the key as well. Do not share one binary cache
between incompatible platforms or Linux distributions.

A restore-key prefix can reuse an older cache for the same MongoDB version, but
the final cache is saved under the full key. Change the MongoDB version, archive
configuration, version-setting files, or dependency lockfile when a fresh binary
layout is needed. Downloaded binaries are not deleted automatically.

## Real-world examples

- [`mongodb-memory-server`'s own CI workflow](https://github.com/typegoose/mongodb-memory-server/blob/89bc9950fc5a4f3d021b0db3e02221735fe07a51/.github/workflows/tests.yml#L66)
  keys its cache by distribution and hashes `**/globalSetup.ts`, where its test
  setup selects the MongoDB version.
- [Mongoose's CI workflow](https://github.com/Automattic/mongoose/blob/17cf1f2025d1378626eeaa5c5f0f660b50db3903/.github/workflows/test.yml#L72)
  keys its cache by operating system and the explicit MongoDB matrix version.
