import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopDir, "..", "..");
const bundleDir = path.join(desktopDir, ".bundle");

const mode = process.argv[2] || "prepare";

if (mode === "clean") {
  rmSync(bundleDir, { recursive: true, force: true });
  process.exit(0);
}

/**
 * Resolves a package's root directory from candidate node_modules bases without walking outside them.
 */
function findPackageDir(pkgName, searchRoots) {
  const relSegments = pkgName.split("/");
  for (const base of searchRoots) {
    const candidate = path.join(base, "node_modules", ...relSegments);
    if (existsSync(path.join(candidate, "package.json"))) {
      return realpathSync(candidate);
    }
  }
  return "";
}

/**
 * Copies a package and its transitive dependencies into bundleNodeModules when engine/node_modules wasn't pre-populated.
 */
function copyRuntimeTree(pkgNames, sourceSearchRoots, bundleNodeModules, copied = new Set()) {
  for (const pkgName of pkgNames) {
    if (copied.has(pkgName)) {
      continue;
    }
    const pkgDir = findPackageDir(pkgName, sourceSearchRoots);
    if (!pkgDir) {
      throw new Error(`Missing runtime dependency '${pkgName}' in coedit-engine / workspace node_modules.`);
    }
    copied.add(pkgName);
    const destDir = path.join(bundleNodeModules, ...pkgName.split("/"));
    if (!existsSync(path.join(destDir, "package.json"))) {
      mkdirSync(path.dirname(destDir), { recursive: true });
      cpSync(pkgDir, destDir, { recursive: true, dereference: true });
    }

    const pkgJson = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    const nestedDeps = Object.keys(pkgJson.dependencies || {});
    if (nestedDeps.length > 0) {
      copyRuntimeTree(nestedDeps, [pkgDir, ...sourceSearchRoots], bundleNodeModules, copied);
    }
  }
}

/**
 * Verifies every declared dependency (and transitive runtime deps) resolves inside rootBundleNodeModules.
 */
function verifyBundledDependencies(
  bundlePackageDir,
  rootBundleNodeModules = realpathSync(path.join(bundlePackageDir, "node_modules")),
  visited = new Set()
) {
  const pkgJsonPath = path.join(bundlePackageDir, "package.json");
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const deps = Object.keys(pkgJson.dependencies || {});
  if (deps.length === 0) {
    return;
  }

  const req = createRequire(pkgJsonPath);

  for (const dep of deps) {
    const localPkgJson = path.join(bundlePackageDir, "node_modules", ...dep.split("/"), "package.json");
    const rootPkgJson = path.join(rootBundleNodeModules, ...dep.split("/"), "package.json");
    const expectedPkgJson = existsSync(localPkgJson) ? localPkgJson : rootPkgJson;
    if (!existsSync(expectedPkgJson)) {
      throw new Error(`Bundled dependency '${dep}' missing under ${rootBundleNodeModules}`);
    }
    const resolvedEntry = realpathSync(req.resolve(dep));
    const rel = path.relative(rootBundleNodeModules, resolvedEntry);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Dependency '${dep}' resolved outside .bundle node_modules (${resolvedEntry})`);
    }
    if (!visited.has(dep)) {
      visited.add(dep);
      verifyBundledDependencies(path.dirname(expectedPkgJson), rootBundleNodeModules, visited);
    }
  }
}

rmSync(bundleDir, { recursive: true, force: true });
const bundleEngineDir = path.join(bundleDir, "services", "coedit-engine");
const bundleClientDir = path.join(bundleDir, "packages", "coedit-client");
mkdirSync(bundleEngineDir, { recursive: true });
mkdirSync(bundleClientDir, { recursive: true });

const engineRoot = path.join(repoRoot, "services", "coedit-engine");
cpSync(path.join(engineRoot, "src"), path.join(bundleEngineDir, "src"), { recursive: true });
cpSync(path.join(engineRoot, "package.json"), path.join(bundleEngineDir, "package.json"));

const enginePkg = JSON.parse(readFileSync(path.join(engineRoot, "package.json"), "utf8"));
const declaredEngineDeps = Object.keys(enginePkg.dependencies || {});
const engineNodeModules = path.join(engineRoot, "node_modules");
const bundleEngineNodeModules = path.join(bundleEngineDir, "node_modules");

if (existsSync(engineNodeModules)) {
  cpSync(engineNodeModules, bundleEngineNodeModules, {
    recursive: true,
    dereference: true,
    filter: (src) => path.basename(src) !== ".bin",
  });
}

// Fill any hoisted dependencies missing from services/coedit-engine/node_modules and strictly verify resolution.
const sourceSearchRoots = [engineRoot, desktopDir, repoRoot];
copyRuntimeTree(declaredEngineDeps, sourceSearchRoots, bundleEngineNodeModules);
verifyBundledDependencies(bundleEngineDir);

const clientRoot = path.join(repoRoot, "packages", "coedit-client");
cpSync(path.join(clientRoot, "src"), path.join(bundleClientDir, "src"), { recursive: true });
cpSync(path.join(clientRoot, "package.json"), path.join(bundleClientDir, "package.json"));
const clientPkg = JSON.parse(readFileSync(path.join(clientRoot, "package.json"), "utf8"));
const declaredClientDeps = Object.keys(clientPkg.dependencies || {});
if (declaredClientDeps.length > 0) {
  const bundleClientNodeModules = path.join(bundleClientDir, "node_modules");
  copyRuntimeTree(declaredClientDeps, [clientRoot, ...sourceSearchRoots], bundleClientNodeModules);
  verifyBundledDependencies(bundleClientDir);
}

if (!existsSync(path.join(bundleEngineDir, "src", "server.mjs"))) {
  console.error("[prepare_bundle] Failed to copy coedit-engine into .bundle");
  process.exit(1);
}
for (const reqPath of [
  path.join(repoRoot, "AGENTS.md"),
  path.join(repoRoot, "plugins", "coedit", "plugin.json"),
  path.join(repoRoot, ".agents", "skills"),
  path.join(repoRoot, "mcp-servers", "common", "project_store.py"),
]) {
  if (!existsSync(reqPath)) {
    console.error(`[prepare_bundle] Required studio-bundle asset missing: ${reqPath}`);
    process.exit(1);
  }
}
console.log(
  `[prepare_bundle] Prepared .bundle for electron-builder (${declaredEngineDeps.length} engine runtime deps verified).`
);
