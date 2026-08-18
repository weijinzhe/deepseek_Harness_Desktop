/**
 * after-pack.js — electron-builder afterPack 钩子。
 *
 * 用途：由于构建配置了 signAndEditExecutable:false（规避 winCodeSign 符号链接
 * 问题），exe 不会自动嵌入自定义图标。这里在应用目录打包完成后，用 rcedit
 * 给主 exe 嵌入项目根 icon.ico（黑色鲸鱼），确保安装后任务栏/快捷方式显示
 * 正确图标。
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function findRcedit() {
	const candidates = [];
	// 1) 显式指定
	if (process.env.DSH_RCEDIT_PATH) candidates.push(process.env.DSH_RCEDIT_PATH);
	// 2) electron-builder 的 winCodeSign 缓存里通常有 rcedit-x64.exe
	const builderCache = process.env.ELECTRON_BUILDER_CACHE || path.join(process.env.LOCALAPPDATA || "", "electron-builder", "Cache");
	const wsDir = path.join(builderCache, "winCodeSign");
	if (fs.existsSync(wsDir)) {
		for (const v of fs.readdirSync(wsDir)) {
			const p = path.join(wsDir, v, "rcedit-x64.exe");
			if (fs.existsSync(p)) candidates.push(p);
		}
	}
	for (const c of candidates) if (fs.existsSync(c)) return c;
	return null;
}

exports.default = async function (context) {
	const { appOutDir, electronPlatformName, packager } = context;
	if (electronPlatformName !== "win32") return;

	const rcedit = findRcedit();
	if (!rcedit) {
		console.log("[after-pack] rcedit not found, skip icon embed");
		return;
	}
	const projectDir = packager.projectDir || packager.info.projectDir;
	const exe = path.join(appOutDir, "DeepSeek Harness Desktop.exe");
	const icon = path.join(projectDir, "icon.ico");
	if (!fs.existsSync(exe) || !fs.existsSync(icon)) {
		console.log("[after-pack] exe or icon missing, skip");
		return;
	}
	console.log(`[after-pack] embedding icon into ${exe}`);
	execFileSync(rcedit, [exe, "--set-icon", icon], { stdio: "inherit" });
	console.log("[after-pack] icon embedded OK");
};
