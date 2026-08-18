# apply-collector-patch.ps1 — 重新应用 app-builder 依赖收集器补丁。
# 原因：npm install 会还原 node_modules，导致 @deepseek-ai/dsh-* 依赖树在
# 打包时被收集器遗漏（见 README「已知构建注意事项」）。运行本脚本后即可打包。
$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)

$target = Join-Path (Get-Location) "node_modules\app-builder-lib\out\util\packageDependencies.js"
if (-not (Test-Path $target)) { throw "找不到 $target，请先 npm install" }

$script = @'
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createLazyProductionDeps = createLazyProductionDeps;
const lazy_val_1 = require("lazy-val");
const appBuilder_1 = require("./appBuilder");
const fs = require("fs");
const path = require("path");
function readVersion(pkgJsonPath) {
    try {
        return JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")).version || "0.0.0";
    }
    catch (_a) {
        return "0.0.0";
    }
}
function collectNested(base, prefix, out) {
    if (!fs.existsSync(base))
        return;
    for (const child of fs.readdirSync(base)) {
        const childDir = path.join(base, child);
        const childPkg = path.join(childDir, "package.json");
        if (!fs.existsSync(childPkg))
            continue;
        out.push({ name: `${prefix}${child}`, version: readVersion(childPkg), dir: childDir });
        collectNested(path.join(childDir, "node_modules"), "", out);
    }
}
function augmentDeepseekAiPackages(tree, projectDir) {
    const known = new Set(tree.map((it) => it.name));
    const result = tree.slice();
    const scopesDir = path.join(projectDir, "node_modules", "@deepseek-ai");
    if (fs.existsSync(scopesDir)) {
        for (const name of fs.readdirSync(scopesDir)) {
            const fullName = `@deepseek-ai/${name}`;
            if (known.has(fullName))
                continue;
            const dir = path.join(scopesDir, name);
            const pkgJson = path.join(dir, "package.json");
            if (!fs.existsSync(pkgJson))
                continue;
            const dep = { name: fullName, version: readVersion(pkgJson), dir };
            const conflicts = [];
            collectNested(path.join(dir, "node_modules"), "", conflicts);
            collectNested(path.join(dir, "node_modules", "@"), "@", conflicts);
            if (conflicts.length > 0)
                dep.conflictDependency = conflicts;
            result.push(dep);
            known.add(fullName);
        }
    }
    for (const dep of result) {
        if (dep.conflictDependency == null)
            continue;
        dep.conflictDependency = dep.conflictDependency.filter((c) => !(c.name.startsWith("@deepseek-ai/") && known.has(c.name)));
        if (dep.conflictDependency.length === 0)
            delete dep.conflictDependency;
    }
    const nmRoot = path.resolve(projectDir, "node_modules");
    for (const dep of result) {
        if (dep.conflictDependency == null)
            continue;
        const promoted = [];
        const kept = [];
        for (const c of dep.conflictDependency) {
            let isTopLevel = false;
            try {
                const rel = path.relative(nmRoot, path.resolve(c.dir));
                isTopLevel = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.includes(path.sep);
            }
            catch (_b) {
                isTopLevel = false;
            }
            if (isTopLevel && !known.has(c.name)) {
                const expectedDir = path.join(nmRoot, ...c.name.split("/"));
                if (fs.existsSync(path.join(expectedDir, "package.json"))) {
                    result.push({ name: c.name, version: readVersion(path.join(expectedDir, "package.json")), dir: expectedDir });
                    known.add(c.name);
                    promoted.push(c.name);
                    continue;
                }
            }
            kept.push(c);
        }
        if (promoted.length > 0)
            console.log(`[packageDependencies] promoted ${promoted.join(", ")} to top-level tree`);
        if (kept.length === 0)
            delete dep.conflictDependency;
        else
            dep.conflictDependency = kept;
    }
    return result;
}
function createLazyProductionDeps(projectDir, excludedDependencies, flatten) {
    return new lazy_val_1.Lazy(async () => {
        const args = ["node-dep-tree", "--dir", projectDir];
        if (flatten)
            args.push("--flatten");
        if (excludedDependencies != null) {
            for (const name of excludedDependencies) {
                args.push("--exclude-dep", name);
            }
        }
        const tree = await (0, appBuilder_1.executeAppBuilderAsJson)(args);
        return augmentDeepseekAiPackages(tree, projectDir);
    });
}
'@

Set-Content -Path $target -Value $script -Encoding UTF8
Write-Host "已应用收集器补丁: $target"
Write-Host "验证："
node -e "const {createLazyProductionDeps}=require('./node_modules/app-builder-lib/out/util/packageDependencies.js');createLazyProductionDeps(process.cwd(),null,true).value.then(t=>{console.log('total:',t.length);console.log('win32-x64-msvc:',t.some(x=>x.name==='node-addon-require-builtin-win32-x64-msvc'));});"
