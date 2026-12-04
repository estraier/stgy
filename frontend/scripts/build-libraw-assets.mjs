import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readlink, rename, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LIBRAW_WASM_VERSION = "1.6.0";
const scriptDir = dirname(fileURLToPath(import.meta.url));
const frontendDir = dirname(scriptDir);

const variants = [
  {
    sourceDir: join(frontendDir, ".cache", `libraw-wasm-stgy-${LIBRAW_WASM_VERSION}`, "dist"),
    destinationDir: join(frontendDir, "public", "vendor", "libraw-wasm"),
  },
  {
    sourceDir: join(frontendDir, ".cache", `libraw-wasm-stgy-${LIBRAW_WASM_VERSION}-threaded`, "dist"),
    destinationDir: join(frontendDir, "public", "vendor", "libraw-wasm-threaded"),
  },
];

// Do not use fs.cp() for directory trees: on some Node.js versions it can
// attempt to mkdir an already-created destination and fail with EEXIST.
async function copyTree(sourceDir, destinationDir) {
  await mkdir(destinationDir, { recursive: true });
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name);
    const destination = join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      await copyTree(source, destination);
    } else if (entry.isFile()) {
      await copyFile(source, destination);
    } else if (entry.isSymbolicLink()) {
      await symlink(await readlink(source), destination);
    } else {
      throw new Error(`Unsupported LibRaw asset type: ${source}`);
    }
  }
}

execFileSync(process.execPath, [join(scriptDir, "build-libraw-wasm.mjs")], {
  cwd: frontendDir,
  stdio: "inherit",
});

for (const { sourceDir, destinationDir } of variants) {
  await mkdir(dirname(destinationDir), { recursive: true });
  const replacementId = `${process.pid}-${randomUUID()}`;
  const stagingDir = `${destinationDir}.stgy-stage-${replacementId}`;
  const backupDir = `${destinationDir}.stgy-backup-${replacementId}`;
  try {
    // Prepare the complete replacement without disturbing working assets.
    await copyTree(sourceDir, stagingDir);
    let hadPrevious = false;
    try {
      await rename(destinationDir, backupDir);
      hadPrevious = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    try {
      await rename(stagingDir, destinationDir);
    } catch (error) {
      if (hadPrevious) {
        try {
          await rename(backupDir, destinationDir);
        } catch (restoreError) {
          throw new AggregateError([error, restoreError],
            `LibRaw asset replacement and rollback failed: ${destinationDir}`);
        }
      }
      throw error;
    }
    if (hadPrevious) await rm(backupDir, { recursive: true, force: true });
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}
