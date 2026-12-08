---
id: supported-systems
title: 'Supported Systems'
---

Currently Supported platforms:
<!--Platfrom taken from "MongoBinaryDownloadUrl.get*"-->
- `win32` / `windows`
- `macos` / `osx` / `darwin`
- `linux`

Officially Supported Architectures:
<!--Platfrom taken from "MongoBinaryDownloadUrl.translateArch"-->
- `x64` / `x86_64`
- `arm64` / `aarch64` (only some linux distros have binaries)

:::note
On systems that have native arch translation (like ARM MacOS), the architecture will need to be overwritten with `MONGOMS_ARCH=x64`.
:::

---

Legend:

- <span class="badge badge--success">Supported</span> means that it is supported by mongodb natively or is a distro that is based on a supported distro.
- <span class="badge badge--warning">Untested</span> means that it is not tested on hardware and so not verified to work.
- <span class="badge badge--warning">Outdated</span> means that the current mappings for MMS are outdated and may not have proper tests.
- <span class="badge badge--danger">Unsupported</span> means that it is unsupported by MMS *and* mongodb.
- <span class="badge badge--secondary">Working</span> means that it is supported by MMS but not by mongodb natively and not based on a supported distro.

## Windows

<span class="badge badge--success">Supported</span>

Should just work out of the box

## MacOS

<span class="badge badge--success">Supported</span>

On x64 systems, it should work right out of the box<br/>
Since Mongodb 6.0.0, they have `arm64` binaries<br/>
Uses `arm64` binaries for all versions above or equal to `6.0.0`, for older versions falls back to using `x86_64` binaries (requires Rosetta)<br/>
Usage of the `x86_64` binary can be forced with [`MONGOMS_ARCH=x64`](../api/config-options.md#arch) (or equal in `package.json`)

## Linux

Depends on the distribution, many common ones should just work right out of the box

### Ubuntu (and based on systems)

<span class="badge badge--success">Supported</span>

(uses mongodb's `ubuntu` release)<br/>
Lowest supported Distribution version is `1604`<br/>
Highest version is `2604` (higher versions will be clamped to this value)<br/>
Default version is `2404`<br/>
Architectures Supported: `x86_64`, `arm64`(`aarch64`)

Lower ubuntu versions may be used if there do not exist ones for the current version, unless they are known to not work.
Specifically, the mapping of when a ubuntu version is started to be supported:

| Mongodb version range | Ubuntu version |
| :-------------------: | :------------: |
|    `3.2.7 - 4.4.x`    |    `16.04`     |
|   `3.6.20 - 6.0.x`    |    `18.04`     |
|    `4.4.0 - 8.3.x`    |    `20.04`     |
|    `6.0.4 - Unset`    |    `22.04`     |
|    `8.0.0 - Unset`    |    `24.04`     |
|    `9.0.4 - Unset`    |    `26.04`     |

:::note
For binaries that use `20.04` require `libssl1.1` to be installed, which is not provided with ubuntu `22.04` or higher!  
See [this mongodb issue](https://jira.mongodb.org/browse/SERVER-62300).
:::

### Debian

<span class="badge badge--success">Supported</span>

(uses mongodb's `debian` release)<br/>
Lowest supported Distribution version is `9.2`<br/>
Highest version is `13` (higher versions will be clamped to this value)<br/>
Default version is `12` (when in `unstable` or `testing`, otherwise none)

Lower debian versions may be used if there do not exist ones for the current version, unless they are known to not work.
Specifically, the mapping of when a debian version is started to be supported:

| Mongodb version range | Debian version |
| :-------------------: | :------------: |
|    `4.2.1 - 6.0.x`    |      `10`      |
|    `5.0.8 - 7.0.x`    |      `11`      |
|    `7.0.5 - Unset`    |      `12`      |
|    `9.0.2 - Unset`    |      `13`      |

### Fedora

<span class="badge badge--success">Supported</span>

(uses mongodb's `rhel` release)<br/>
Lowest supported Distribution version is `12`<br/>
Highest version is `42` (see note) (higher versions will be clamped to this value)<br/>
Default version is `34`

Mongodb compat chart (x86_64)
(Limited to currently known mongodb versions as of writing)

| Fedora versions | RHEL mapping |  Mongodb versions  |
| :-------------: | :----------: | :----------------: |
|     `>=34`      | `9.0 \| 9.3` | `>=6.0.4 <=8.0.9`  |
|     `>=28`      |    `8.0`     | `>=3.4.24 <=8.0.9` |

:::note
There are no official builds from mongodb for fedora.  
This mapping to RHEL is based on the table in [Relationship between Fedora and RHEL](https://docs.fedoraproject.org/en-US/quick-docs/fedora-and-red-hat-enterprise-linux/index.html#_history_of_red_hat_enterprise_linux_and_fedora).
:::

### Rhel

<span class="badge badge--warning">Untested</span>

(uses mongodb's `rhel` release)<br/>
Lowest supported Distribution version is `6.2`<br/>
Highest version is `10` (higher versions will be clamped to this value)<br/>
Default version is `9.3`<br/>
Architectures Supported: `x86_64`, `arm64`(`aarch64`)

:::note
`arm64`/`aarch64` support is only for Rhel 8.2 & mongodb 4.4.2 or Rhel 9 & mongodb 6.0.7
:::

Lower rhel versions may be used if there do not exist ones for the current version, unless they are known to not work.
Specifically, the mapping of when a debian version is started to be supported:

| Mongodb version range | rhel version |
| :-------------------: | :----------: |
|    `3.0.0 - 4.4.x`    |     `6`      |
|    `3.0.0 - 7.0.x`    |     `7`      |
|   `3.4.24 - Unset`    |     `8`      |
|    `6.0.4 - Unset`    |     `9`      |
|   `7.0.41 - Unset`    |     `10`     |

### Amazon

<span class="badge badge--success">Supported</span>

(uses mongodb's `amazon` release)<br/>
Lowest supported Distribution version is `1`<br/>
Highest version is `2`<br/>
Default version is `1`

### ElementaryOS

<span class="badge badge--warning">Untested</span> <span class="badge badge--warning">Outdated</span>

(uses mongodb's `ubuntu` release)<br/>
Lowest supported Distribution version is `4`<br/>
Highest version is `7`<br/>
Default version is `7`

### Linux Mint

<span class="badge badge--success">Supported</span>

(uses mongodb's `ubuntu` release)<br/>
Lowest supported Distribution version is `18`<br/>
Highest version is `22`<br/>
Default version is `22`

### Suse

<span class="badge badge--warning">Untested</span> <span class="badge badge--warning">Outdated</span>

(uses mongodb's `suse` release)<br/>
Lowest supported Distribution version is `11`<br/>
Highest version is `15`<br/>
Default version is `15`

:::note
Currently the only test is `opensuse-tumbleweed`. More OS testing data would be appreciated (follow [Issue Template `Distribution Support`](https://github.com/typegoose/mongodb-memory-server/issues/new?template=distribution-support.md)).
:::
:::note
Suse `15` binaries still require OpenSSL 1.1 installed. This may conflict with latest versions of `opensuse-tumbleweed`.
A workaround reported to work is to use the `rhel-9` binaries via config option [`DISTRO`](../api/config-options.md#distro).
[Original Comment on #948](https://github.com/typegoose/mongodb-memory-server/issues/948#issuecomment-3372911839).
:::

### Arch

<span class="badge badge--danger">Unsupported</span> <span class="badge badge--secondary">Working</span>

There are no official mongodb builds for Arch Distributions, but the `ubuntu` binaries work on most Arch systems, so they are used.<br/>
Currently Mapping to: `ubuntu2404`

:::note
Because Arch* doesn't base on ubuntu, there is no specific ubuntu version associated with an arch version, so it defaults to highest supported `ubuntu` version
:::
:::note
MongoDB Binary versions before `6.0.4` require OpenSSL 1.1 installed, on arch can be installed via `core/openssl-1.1`.
:::

### Gentoo

<span class="badge badge--danger">Unsupported</span> <span class="badge badge--secondary">Working</span>

There are no official mongodb builds for Gentoo Distributions, but the `debian` binaries work on most Gentoo systems, so they are used.<br/>
Currently Mapping to: `debain12`

:::note
Because Gentoo doesn't base on debian, there is no specific debian version associated with an gentoo version, so it defaults to highest supported `debian` version
:::

### Alpine

<span class="badge badge--danger">Unsupported</span>

There are no official mongodb builds alpine, though there are some unofficial build of mongodb build for it which can be used

### NixOS

<span class="badge badge--danger">Unsupported</span>

There are no official mongodb builds for NixOS, however some users report the ubuntu binaries work with some extra configuration on NixOS, see [Issue #782](https://github.com/typegoose/mongodb-memory-server/issues/782)
