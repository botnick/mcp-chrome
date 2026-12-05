# Contributing

## Setup

Node.js >= 22.18, pnpm (the version is pinned in `app/chrome-extension/package.json` →
`packageManager`; `corepack enable` picks it up), Rust stable (MSVC toolchain on Windows), a
Chromium browser. macOS, Linux or Windows.

The extension (`app/chrome-extension`) is a standalone pnpm project; the Rust crate
(`app/mcp-chrome-rs`) is built with cargo. There is no package.json at the repo root.

```bash
cd app/chrome-extension
pnpm install
pnpm dev              # WXT dev build with reload, or: pnpm run build
cd ../mcp-chrome-rs
cargo build --release # the mcp-chrome binary
cd ../..
scripts/install.sh --skip-build   # install binary, manifest and service from your build
                                  # Windows: scripts\install.ps1 -SkipBuild
```

Load `app/chrome-extension/.output/chrome-mv3` as an unpacked extension (see the README).

## Before opening a PR

```bash
cd app/chrome-extension
pnpm run lint
pnpm run compile      # vue-tsc; also fails if a tool schema has no implementation
pnpm run format       # Prettier (config in package.json → "prettier")
cd ../mcp-chrome-rs
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

CI is the gate: it runs these checks (Rust on Linux x86_64/arm64, macOS and Windows), builds the
extension and the binaries as artifacts and runs the installers on macOS and Windows. There are no
git hooks. Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/).

## Releases

Bump versions, then push a tag `vX.Y.Z`. `.github/workflows/release.yml` builds the extension
zip and `mcp-chrome` archives for macOS (universal), Linux x86_64/arm64 and Windows x86_64/arm64,
writes `SHA256SUMS` and creates a GitHub Release with generated notes.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit and how to add a tool.
