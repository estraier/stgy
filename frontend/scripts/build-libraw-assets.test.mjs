import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(scriptDir, "build-libraw-assets.mjs");

async function withFixture(callback) {
  const root = await mkdtemp(join(tmpdir(), "stgy-libraw-copy-"));
  const frontendDir = join(root, "frontend");
  try {
    const fixtureScripts = join(frontendDir, "scripts");
    await mkdir(fixtureScripts, { recursive: true });
    await copyFile(scriptPath, join(fixtureScripts, "build-libraw-assets.mjs"));
    await writeFile(join(fixtureScripts, "build-libraw-wasm.mjs"), "// Cached test fixtures need no build.\n");
    await callback(frontendDir, () =>
      execFileSync(process.execPath, [join(fixtureScripts, "build-libraw-assets.mjs")], {
        cwd: frontendDir,
        stdio: "pipe",
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const names = [
  ["libraw-wasm-stgy-1.6.0", "libraw-wasm"],
  ["libraw-wasm-stgy-1.6.0-threaded", "libraw-wasm-threaded"],
];

test("LibRaw asset deployment replaces stale trees and supports repeated builds", async () => {
  await withFixture(async (frontendDir, build) => {
    for (const [cacheName, vendorName] of names) {
      const distDir = join(frontendDir, ".cache", cacheName, "dist");
      await mkdir(join(distDir, "nested"), { recursive: true });
      await writeFile(join(distDir, "libraw.wasm"), `wasm-${vendorName}`);
      await writeFile(join(distDir, "nested", "index.js"), `js-${vendorName}`);
      await symlink("nested/index.js", join(distDir, "index.js"));
      const vendorDir = join(frontendDir, "public", "vendor", vendorName);
      await mkdir(vendorDir, { recursive: true });
      await writeFile(join(vendorDir, "stale-file"), "obsolete");
    }
    build();
    build();
    for (const [, vendorName] of names) {
      const vendorDir = join(frontendDir, "public", "vendor", vendorName);
      assert.equal(await readFile(join(vendorDir, "libraw.wasm"), "utf8"), `wasm-${vendorName}`);
      assert.equal(await readFile(join(vendorDir, "index.js"), "utf8"), `js-${vendorName}`);
      assert.deepEqual((await readdir(vendorDir)).sort(), ["index.js", "libraw.wasm", "nested"]);
    }
  });
});

test("LibRaw asset deployment preserves current assets if the source is missing", async () => {
  await withFixture(async (frontendDir, build) => {
    const vendorDir = join(frontendDir, "public", "vendor", "libraw-wasm");
    await mkdir(vendorDir, { recursive: true });
    await writeFile(join(vendorDir, "libraw.wasm"), "previous-working-version");
    assert.throws(build);
    assert.equal(await readFile(join(vendorDir, "libraw.wasm"), "utf8"), "previous-working-version");
    assert.deepEqual((await readdir(join(frontendDir, "public", "vendor"))), ["libraw-wasm"]);
  });
});
