# Contributing

## Setup

Node.js >= 22.18, pnpm (the version is pinned in `package.json` → `packageManager`; `corepack enable`
picks it up), Rust stable (MSVC toolchain on Windows), a Chromium browser. macOS, Linux or Windows.

```bash
pnpm install
pnpm build:shared
pnpm dev:extension    # WXT dev build with reload, or: pnpm build:extension
pnpm build:host       # cargo build --release of the Rust binary
scripts/install.sh --skip-build   # install binary, manifest and service from your build
                                  # Windows: scripts\install.ps1 -SkipBuild
```

Load `app/chrome-extension/.output/chrome-mv3` as an unpacked extension (see the README).

## Before opening a PR

```bash
pnpm lint
pnpm typecheck
pnpm test
cargo fmt --check --manifest-path app/mcp-chrome-rs/Cargo.toml
cargo clippy --manifest-path app/mcp-chrome-rs/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path app/mcp-chrome-rs/Cargo.toml
```

These are the checks CI runs (Rust on Linux x86_64/arm64, macOS and Windows). CI also builds the
extension and the binaries as artifacts and runs the installers on macOS and Windows.
Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (enforced by
commitlint via husky).

## Releases

Bump versions, then push a tag `vX.Y.Z`. `.github/workflows/release.yml` builds the extension
zip and `mcp-chrome` archives for macOS (universal), Linux x86_64/arm64 and Windows x86_64/arm64,
writes `SHA256SUMS` and creates a GitHub Release with generated notes.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit and how to add a tool.
