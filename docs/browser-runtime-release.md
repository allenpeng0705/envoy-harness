# Browser runtime GitHub releases

OTA channel for EnvoyHome and EnvoyDev. Spec: EnvoyHome `design_doc/agreed/Browser-Runtime-OTA.md`.

## Cut a release

1. Merge `scripts/build-runtime-pack.mjs`, merge workflow, and `merge-runtime-release-manifest.mjs` on `main`.
2. Tag and push:

```bash
git tag runtime-v0.1.0
git push origin runtime-v0.1.0
```

3. Wait for **Browser runtime release** workflow — assets include per-platform `harness-runtime-*.tar.zst` (or `.tar` if zstd unavailable) and a merged `manifest.json`.
4. Smoke from EnvoyHome checkout:

```bash
node scripts/smoke-browser-runtime-github.mjs
```

5. In EnvoyHome / EnvoyDev: Settings → **Browser runtime** → Check for updates → Apply → restart daemon.

## Local pack (no GitHub)

```bash
pnpm install && pnpm run build
node scripts/build-runtime-pack.mjs --out dist/runtime-pack
```