# DeepSeek Harness 桌面版

把 DeepSeek Harness（DSH）的 Web 界面封装成 Windows 桌面应用：
双击图标即可启动，**无需打开命令行**。

## 下载

前往 [Releases 页面](https://github.com/weijinzhe/deepseek_Harness_Desktop/releases) 下载：

- **安装版（推荐）**：`DeepSeek Harness Desktop-Setup-1.0.0.exe` —— 安装向导，自动创建桌面/开始菜单快捷方式
- **便携版**：`DeepSeek Harness Desktop-Portable-1.0.0.exe` —— 免安装，直接运行（首次启动需解压约 2 万个文件，请耐心等待）

## 使用说明

### 安装版（推荐）

1. 运行 `dist/DeepSeek Harness Desktop-Setup-1.0.0.exe`（约 110MB）
2. 按向导安装（可自定义安装目录；安装过程复制约 2.3 万个文件，可能需要几分钟）
3. 安装完成后，从桌面快捷方式或开始菜单启动 **DeepSeek Harness**

### 便携版

直接运行 `dist/DeepSeek Harness Desktop-Portable-1.0.0.exe`，无需安装。

## 特性

- 启动时自动运行 DSH Web 服务（等价于 `dsh web`），并在独立应用窗口中打开界面
- **自动分配空闲端口**：不再占用固定 3080 端口，可与其他 DSH 实例（如浏览器里
  的 `dsh web`）同时运行互不冲突；需要固定端口时可设置环境变量
  `DSH_DESKTOP_PORT=3080`
- **兼容远程桌面/虚拟机**：强制软件渲染（禁用 GPU 加速），远程会话下不会因
  GPU 进程崩溃而无窗口
- 复用你现有的 DSH 配置（`%USERPROFILE%\.dsh`）：API 凭据、历史会话全部保留
- 工作区目录：`%USERPROFILE%\DeepSeekHarness\workspace`
- 关闭窗口即自动优雅关闭服务（通过 stdin 通知）
- 服务日志：`%APPDATA%\DeepSeek Harness Desktop\dsh-server.log`
- 主进程诊断日志（渲染进程崩溃、加载失败等）：`%APPDATA%\DeepSeek Harness Desktop\app.log`
- 单实例：重复双击会聚焦已有窗口，不会重复启动服务
- 启动超时保护：90 秒未就绪会弹出错误提示（附日志），不会无限加载

## 环境要求

- Windows 10/11 x64
- **Node.js**（运行 DSH 服务需要；本机已安装时自动使用）
- 若系统未安装 Node.js，应用会自动回退到 Electron 内置的 Node 运行时

## 开发者：如何重新构建

```powershell
# 安装依赖（npm v11 会拦截部分安装脚本，需先批准）：
npm install
npm install-scripts approve electron @deepseek-ai/dsh-subprocess-local koffi node-pty @google/genai protobufjs
npm rebuild electron @deepseek-ai/dsh-subprocess-local koffi node-pty @google/genai protobufjs --foreground-scripts

# 打包安装程序 + 便携版：
npm run dist
```

产物输出到 `dist/` 目录。

### 已知构建注意事项

- **app-builder 依赖收集器补丁**：`app-builder-bin` 的 `node-dep-tree` 对
  `@deepseek-ai/dsh-*` 依赖子树识别不全（只收集 9 个包），会导致打包产物缺失
  DSH 运行时依赖。项目通过补丁
  `node_modules/app-builder-lib/out/util/packageDependencies.js` 修正：
  补充缺失的 `@deepseek-ai` 包，并把被误标为嵌套冲突的顶层包（如
  `node-addon-require-builtin-win32-x64-msvc`）提升为顶层条目。**重新安装
  依赖（`npm install`）后需重新应用此补丁**（补丁文件保存在
  `scripts/apply-collector-patch.ps1` 中）。
- **winCodeSign 符号链接问题**：打包时 electron-builder 需要下载 winCodeSign
  （内含 macOS 符号链接），在无符号链接特权的环境下解压会失败。配置了
  `"signAndEditExecutable": false` 跳过签名/资源编辑规避（副作用：exe 文件
  图标为 Electron 默认图标，运行时窗口/任务栏图标正常）。
- 网络受限环境可设置 `ELECTRON_BUILDER_BINARIES_MIRROR` 指向
  npmmirror 镜像加速下载。

## 常见问题

- **提示端口被占用 / 启动失败**：说明 3080 端口已被占用（例如浏览器里已经
  跑着 `dsh web`）。关掉其它 DSH 实例后重试，或设置环境变量
  `DSH_DESKTOP_PORT=0` 让系统自动分配空闲端口。
- **SmartScreen 警告**：安装包未做代码签名，Windows 可能弹出蓝色提示，
  点击"更多信息 → 仍要运行"即可。
- **双击后"没有任何反应"**（进程在运行但看不到窗口）：已修复 —— 根因是
  在部分安装目录（如被安全软件加固过 ACL 的 `D:\Application`）中，Chromium
  渲染进程的 Windows AppContainer 沙箱初始化失败，渲染进程启动即崩溃
  （退出码 0xC00000FB），窗口永远隐藏。现已三重保障：
  1. **默认启用沙箱**，若启动阶段渲染进程崩溃则**自动以 `--no-sandbox`
     重启一次**（标记文件防死循环，成功加载后自动恢复沙箱）；
  2. 窗口 3 秒超时强制显示，绝不静默无响应；
  3. 崩溃/加载失败记录到 `%APPDATA%\DeepSeek Harness Desktop\app.log`。
  另外，若安装目录的 ACL 被安全软件加过异常条目（如 `D:\Application` 上的
  RESTRICTED / AppContainer SID / ALL_APPLICATION_PACKAGES 显式 ACE），可
  用管理员命令行执行 `icacls "D:\Application" /reset /t /c /q` 恢复标准 ACL，
  沙箱即可在该目录正常启用。
