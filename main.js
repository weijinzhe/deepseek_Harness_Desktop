/**
 * main.js — DeepSeek Harness Desktop 主进程。
 *
 * 启动时：
 *   1. 解析可用的 Node 运行时（优先系统 node，找不到时回退到 Electron 内置
 *      Node，即 ELECTRON_RUN_AS_NODE）。
 *   2. 以子进程方式启动 dsh-server.mjs（等价于 `dsh web`）。
 *   3. 解析子进程打印的 "dsh web: http://…" 地址，在应用窗口中加载界面。
 *   4. 退出时通过 stdin 通知子进程优雅关闭 DSH 服务。
 */
const { app, BrowserWindow, dialog, Tray, Menu, nativeImage } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const APP_NAME = "DeepSeek Harness Desktop";
const SERVER_URL_RE = /(https?:\/\/127\.0\.0\.1:\d+)/;

app.setName(APP_NAME);
// 远程桌面/虚拟 GPU 环境下 Chromium GPU 进程会崩溃（FATAL: GPU process isn't
// usable）导致应用无窗口退出。这里强制软件渲染，并把 GPU 并入主进程：
// - disableHardwareAcceleration / disable-gpu：完全禁用硬件加速
// - in-process-gpu：GPU 在主进程内运行，即使初始化失败也不会因独立 GPU 进程
//   崩溃而 FATAL 整个应用
// - disable-gpu-compositing：禁用 GPU 合成，避免远程会话下的合成器崩溃
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-gpu");
app.commandLine.appendSwitch("disable-gpu-compositing");
app.commandLine.appendSwitch("in-process-gpu");
// 渲染进程沙箱自动降级（2026-08-18 修复"双击无反应"）。
// 背景：部分目录（如被安全软件加固过 ACL 的 D:\Application）会导致 Chromium
// 渲染进程的 Windows AppContainer 沙箱初始化失败，渲染进程启动即崩溃
// （退出码 0xC00000FB），ready-to-show 永不触发，窗口永远隐藏。策略：
//   - 默认启用沙箱（更安全）；
//   - 启动阶段渲染进程崩溃时，自动以 --no-sandbox 重启一次（userData 下
//     标记文件防止无限重启；降级实例成功加载后清除标记，下次恢复沙箱）。
const inNoSandboxMode = process.argv.includes("--no-sandbox");
function sandboxMarkerPath() {
	return path.join(app.getPath("userData"), "no-sandbox-fallback");
}
function trySandboxFallback() {
	try {
		const marker = sandboxMarkerPath();
		if (inNoSandboxMode) return; // 已在降级模式，不再递归重启
		if (fs.existsSync(marker)) {
			appLog("renderer crashed at startup and previous fallback also failed; not relaunching");
			return;
		}
		fs.writeFileSync(marker, new Date().toISOString());
		appLog("renderer crashed at startup; relaunching with --no-sandbox");
		if (serverProc) {
			try { serverProc.kill(); } catch { /* ignore */ }
		}
		app.relaunch({ args: process.argv.slice(1).concat(["--no-sandbox"]) });
		app.exit(0);
	} catch (e) {
		appLog(`sandbox fallback error: ${e}`);
	}
}
// 测试/沙箱环境可把 userData 重定向到工作区内（否则 Electron 会写 %APPDATA%）。
if (process.env.DSH_DESKTOP_USERDATA) {
	app.setPath("userData", process.env.DSH_DESKTOP_USERDATA);
}

let mainWindow = null;
let serverProc = null;
let serverUrl = null;
let serverLogPath = null;
let stopping = false;
let tray = null; // 系统托盘图标（防止被 GC 回收，必须保持全局引用）
let isQuitting = false; // 真正退出标志：托盘"退出"或系统关机时置 true

/* ------------------------------------------------------------------ */
/* 诊断日志                                                             */
/* ------------------------------------------------------------------ */

function appLog(msg) {
	try {
		const dir = app.getPath("userData");
		fs.mkdirSync(dir, { recursive: true });
		fs.appendFileSync(path.join(dir, "app.log"), `[${new Date().toISOString()}] ${msg}\n`);
	} catch {
		/* ignore */
	}
}

// 主进程未捕获异常也写入诊断日志（GUI 应用没有控制台，默认错误无处可见）。
process.on("uncaughtException", (err) => {
	appLog(`uncaughtException: ${err && err.stack ? err.stack : err}`);
});
process.on("unhandledRejection", (reason) => {
	appLog(`unhandledRejection: ${reason && reason.stack ? reason.stack : reason}`);
});

/* ------------------------------------------------------------------ */
/* Node 运行时解析                                                       */
/* ------------------------------------------------------------------ */

function resolveNodeCommand() {
	const probe = spawnSync("node", ["-v"], {
		encoding: "utf8",
		timeout: 8000,
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"]
	});
	if (probe.status === 0 && probe.stdout && probe.stdout.trim().length > 0) {
		return { command: "node", extraEnv: {} };
	}
	// 回退：Electron 内置 Node（子进程继承 ELECTRON_RUN_AS_NODE，嵌套
	// process.execPath 派生也以 Node 模式运行）。
	return { command: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: "1" } };
}

/* ------------------------------------------------------------------ */
/* DSH 服务子进程                                                       */
/* ------------------------------------------------------------------ */

function workspaceDir() {
	// 允许通过 DSH_DESKTOP_WORKSPACE 指定工作区（测试/自定义场景）。
	const override = process.env.DSH_DESKTOP_WORKSPACE;
	const dir = override || path.join(os.homedir(), "DeepSeekHarness", "workspace");
	try {
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	} catch {
		// 主目录不可写时（极少数情况）回退到应用数据目录。
		const fallback = path.join(app.getPath("userData"), "workspace");
		fs.mkdirSync(fallback, { recursive: true });
		return fallback;
	}
}

function startServer() {
	const { command, extraEnv } = resolveNodeCommand();
	const entry = path.join(__dirname, "dsh-server.mjs");
	const logDir = app.getPath("userData");
	fs.mkdirSync(logDir, { recursive: true });
	serverLogPath = path.join(logDir, "dsh-server.log");
	const logStream = fs.createWriteStream(serverLogPath, { flags: "a" });

	const extraArgs = [];
	// 默认让系统自动分配空闲端口：桌面应用在独立窗口中加载解析出的 URL，
	// 端口本身不暴露给用户，固定 3080 反而会与浏览器里已有的 dsh web 冲突
	// （端口被占用时 DSH 服务会挂起，表现为"双击无反应"）。
	// 需要固定端口时可用 DSH_DESKTOP_PORT 覆盖（如 DSH_DESKTOP_PORT=3080）。
	if (process.env.DSH_DESKTOP_PORT) extraArgs.push("--port", process.env.DSH_DESKTOP_PORT);
	else extraArgs.push("--port", "0");
	if (process.env.DSH_DESKTOP_HOST) extraArgs.push("--host", process.env.DSH_DESKTOP_HOST);

	// 沙箱/受限环境测试开关：子进程 stdio 直接继承（无法解析 URL，仅验证 spawn 链路）。
	const inheritStdio = process.env.DSH_DESKTOP_STDIO_INHERIT === "1";

	serverProc = spawn(command, [entry, ...extraArgs], {
		cwd: workspaceDir(),
		env: {
			...process.env,
			...extraEnv,
			FORCE_COLOR: "0",
			NO_COLOR: "1"
		},
		stdio: inheritStdio ? "inherit" : ["pipe", "pipe", "pipe"],
		windowsHide: true,
		shell: false
	});

	if (inheritStdio) {
		if (process.env.DSH_DESKTOP_SMOKE) {
			const t0 = Date.now();
			const timer = setInterval(() => {
				if (Date.now() - t0 > 20000) {
					clearInterval(timer);
					console.log("[smoke] server-still-alive, spawn chain OK");
					app.quit();
				}
			}, 4000);
			timer.unref();
		}
		return;
	}

	const stamp = () => `[${new Date().toISOString()}]`;
	logStream.write(`\n${stamp()} ==== server starting (node=${command}) ====\n`);

	const onData = (chunk) => {
		const text = chunk.toString();
		logStream.write(text);
		if (!serverUrl) {
			const m = text.match(SERVER_URL_RE);
			if (m) {
				serverUrl = m[1];
				logStream.write(`${stamp()} resolved URL: ${serverUrl}\n`);
				if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(serverUrl);
			}
		}
	};
	serverProc.stdout.on("data", onData);
	serverProc.stderr.on("data", onData);

	serverProc.on("exit", (code, signal) => {
		logStream.write(`${stamp()} server exited code=${code} signal=${signal}\n`);
		if (stopping) return;
		if (!serverUrl) {
			const tail = readLogTail(serverLogPath, 30);
			dialog.showErrorBox(
				"DeepSeek Harness 启动失败",
				`DSH 服务未能启动（退出码 ${code}）。\n\n常见原因：端口 3080 已被占用（例如浏览器里已运行 dsh web）。\n\n详细日志：\n${tail}`
			);
		}
		serverProc = null;
		if (!stopping && mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
	});

	// 启动超时保护：90 秒内服务未就绪则提示（避免窗口无限停留在加载页）。
	const readyTimer = setTimeout(() => {
		if (serverUrl || stopping || !serverProc) return;
		const tail = readLogTail(serverLogPath, 20);
		dialog.showErrorBox(
			"DeepSeek Harness 启动超时",
			`DSH 服务在 90 秒内未能就绪，请查看日志：\n${serverLogPath}\n\n日志末尾：\n${tail}`
		);
	}, 90000);
	readyTimer.unref();
}

function readLogTail(file, lines) {
	try {
		const text = fs.readFileSync(file, "utf8");
		const arr = text.trim().split(/\r?\n/);
		return arr.slice(-lines).join("\n");
	} catch {
		return "(无日志)";
	}
}

function stopServer() {
	if (!serverProc) return;
	stopping = true;
	try {
		if (serverProc.stdin && serverProc.stdin.writable) serverProc.stdin.write("shutdown\n");
	} catch {
		/* ignore */
	}
	// 优雅关闭最多等 8 秒，超时强制结束。
	const killer = setTimeout(() => {
		try {
			if (serverProc && !serverProc.killed) serverProc.kill();
		} catch {
			/* ignore */
		}
	}, 8000);
	killer.unref();
	serverProc = null;
}

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

// 第一次隐藏到托盘时提示一次：告知恢复窗口/彻底退出的方法。
function showMinimizeHintOnce() {
	try {
		const flag = path.join(app.getPath("userData"), "minimize-hint-shown");
		if (fs.existsSync(flag)) return;
		fs.writeFileSync(flag, "1");
		dialog.showMessageBox(mainWindow, {
			type: "info",
			title: APP_NAME,
			message: "已最小化到系统托盘",
			detail: "DeepSeek Harness 仍在后台运行。\n\n恢复窗口：点击任务栏托盘（右下角）的图标，或重新双击桌面快捷方式。\n彻底退出：右键托盘图标 →「退出」。",
			buttons: ["知道了"],
			noLink: true
		});
	} catch {
		/* ignore */
	}
}

// 显示并聚焦主窗口（托盘菜单/双击托盘/重复启动时调用）。
function showMainWindow() {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.show();
	mainWindow.focus();
}

// 系统托盘：点右上角 X 后窗口隐藏到托盘，服务继续后台运行；
// 通过托盘菜单"显示主窗口"/"退出"控制，避免误关导致服务中断。
function createTray() {
	try {
		const icon = nativeImage.createFromPath(path.join(__dirname, "icon.ico"));
		tray = new Tray(icon);
		tray.setToolTip(APP_NAME);
		tray.setContextMenu(
			Menu.buildFromTemplate([
				{ label: "显示主窗口", click: showMainWindow },
				{ type: "separator" },
				{
					label: "退出",
					click: () => {
						isQuitting = true;
						app.quit();
					}
				}
			])
		);
		tray.on("click", showMainWindow);
		tray.on("double-click", showMainWindow);
	} catch (err) {
		appLog(`tray creation failed: ${err}`);
	}
}

function createWindow() {
	mainWindow = new BrowserWindow({
		width: 1440,
		height: 900,
		show: false,
		title: APP_NAME,
		icon: path.join(__dirname, "icon.ico"),
		backgroundColor: "#0f172a",
		autoHideMenuBar: true,
		webPreferences: {
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true
		}
	});

	mainWindow.loadFile(path.join(__dirname, "loading.html"));
	// 渲染进程异常（沙箱/显卡/远程桌面等环境）时 ready-to-show 可能永不触发，
	// 窗口会一直保持隐藏，表现就是"双击没有任何反应"。这里做双重保障：
	// 1) ready-to-show 正常触发时立即显示；2) 3 秒超时兜底强制显示，
	// 至少让用户看到窗口（loading 页或错误提示），而不是静默无响应。
	let windowShown = false;
	const showWindow = () => {
		if (windowShown || !mainWindow || mainWindow.isDestroyed()) return;
		windowShown = true;
		mainWindow.show();
	};
	mainWindow.once("ready-to-show", showWindow);
	setTimeout(showWindow, 3000).unref();

	// 诊断日志：渲染进程崩溃 / 页面加载失败时写入 userData/app.log，便于排查。
	let firstPageLoaded = false;
	let fallbackAttempted = false;
	mainWindow.webContents.on("did-finish-load", () => {
		const url = mainWindow.webContents.getURL();
		if (!url.startsWith("http://")) return; // 跳过 loading.html
		firstPageLoaded = true;
		// 降级实例成功加载后清除标记，下次启动恢复沙箱。
		if (inNoSandboxMode) {
			try { fs.rmSync(sandboxMarkerPath(), { force: true }); } catch { /* ignore */ }
		}
	});
	mainWindow.webContents.on("render-process-gone", (_event, details) => {
		appLog(`renderer gone: reason=${details.reason} exitCode=${details.exitCode}`);
		// 启动阶段（DSH 页面尚未加载）渲染进程崩溃 → 尝试沙箱降级重启。
		if (!firstPageLoaded && !fallbackAttempted && !inNoSandboxMode) {
			fallbackAttempted = true;
			trySandboxFallback();
		}
	});
	mainWindow.webContents.on("did-fail-load", (_event, code, desc, url) => {
		appLog(`did-fail-load code=${code} desc=${desc} url=${url}`);
	});

	// 点右上角 X：仅隐藏窗口到托盘，应用与 DSH 服务继续在后台运行；
	// 真正退出只能通过托盘菜单"退出"（或系统关机），此时 isQuitting 为 true。
	mainWindow.on("close", (event) => {
		if (!isQuitting) {
			event.preventDefault();
			mainWindow.hide();
			showMinimizeHintOnce();
		}
	});

	mainWindow.on("closed", () => {
		mainWindow = null;
		stopServer();
	});

	// 拦截新窗口：只允许加载本地 DSH 地址；外部链接交给系统浏览器。
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:")) {
			return { action: "allow" };
		}
		require("electron").shell.openExternal(url);
		return { action: "deny" };
	});

	// 服务已在启动前就绪的情况（极快的本地服务）。
	if (serverUrl && !mainWindow.isDestroyed()) mainWindow.loadURL(serverUrl);

	// 冒烟测试模式：DSH_DESKTOP_SMOKE=1 时，DSH 页面加载完成后自动退出（自动化验证用）。
	if (process.env.DSH_DESKTOP_SMOKE) {
		mainWindow.webContents.on("did-finish-load", () => {
			const url = mainWindow.webContents.getURL();
			if (!url.startsWith("http://")) return; // 跳过 loading.html
			console.log(`[smoke] loaded: ${url}`);
			setTimeout(() => app.quit(), 3000);
		});
	}
}

/* ------------------------------------------------------------------ */
/* 应用生命周期                                                         */
/* ------------------------------------------------------------------ */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	app.quit();
} else {
	app.on("second-instance", () => {
		// 重复双击快捷方式/exe：恢复（可能是隐藏状态的）主窗口。
		showMainWindow();
	});

	app.whenReady().then(() => {
		createTray();
		createWindow();
		startServer();
	});

	app.on("window-all-closed", () => {
		app.quit();
	});

	app.on("before-quit", () => {
		// 任何真正的退出路径（托盘"退出"、系统关机、冒烟测试等）都会先经过这里。
		isQuitting = true;
		if (!stopping) stopServer();
	});

	app.on("activate", () => {
		if (mainWindow === null && process.platform === "darwin") createWindow();
	});
}
