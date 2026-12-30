import { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage, shell } from "electron";
import { access, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import electronUpdater from "electron-updater";
import { startHarnessServer } from "../src/server.js";
import { loadConfig } from "../src/core/config.js";

const { autoUpdater } = electronUpdater;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "error";

interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  latestVersion?: string;
  percent?: number;
  message?: string;
  releaseNotes?: string;
  isPortable: boolean;
  feedUrl: string;
  feedLabel: string;
  manualCheck: boolean;
}

interface FeedTarget {
  url: string; // generic base url ending without slash, or github releases download base
  label: string;
  github?: { owner: string; repo: string };
}

const DEFAULT_GITHUB = { owner: "ZeroVectorWang", repo: "weft-harness" };

function parseFeedInput(raw: string): FeedTarget | null {
  const value = raw.trim().replace(/\/+$/, "");
  if (!value) return null;
  const ghMatch = value.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#]+)$/i) ?? value.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (ghMatch) {
    const [, owner, repoRaw] = ghMatch;
    const repo = repoRaw.replace(/\.git$/i, "");
    return {
      url: `https://github.com/${owner}/${repo}/releases/latest/download`,
      label: `GitHub ${owner}/${repo}`,
      github: { owner, repo },
    };
  }
  if (/^https?:\/\//i.test(value)) {
    return { url: value, label: value };
  }
  throw new Error("更新地址必须是 GitHub 仓库（owner/repo 或 URL）或 http(s) 的 latest.yml 目录地址");
}

function compareVersion(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(/[.-]/).map((x) => Number(x) || 0);
  const pb = b.replace(/^v/, "").split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

let server: import("node:http").Server | null = null;
let mainWindow: BrowserWindow | null = null;

async function createClient() {
  const isDev = !app.isPackaged;
  const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR);
  const projectRoot = isDev ? app.getAppPath() : app.getPath("userData");
  const configDir = path.join(projectRoot, "config");
  const configFile = path.join(configDir, "harness.json");
  const defaultConfig = isDev
    ? configFile
    : path.join(process.resourcesPath, "default-config", "harness.json");
  const publicFile = isDev
    ? path.join(projectRoot, "src", "web", "public", "index.html")
    : path.join(process.resourcesPath, "public", "index.html");
  const updateSettingsFile = path.join(app.getPath("userData"), "update-settings.json");

  await mkdir(configDir, { recursive: true });
  if (!isDev) {
    try {
      await access(configFile);
    } catch {
      await copyFile(defaultConfig, configFile);
    }
  }

  const started = await startHarnessServer({
    rootDir: projectRoot,
    configFile,
    publicFile,
    port: 0,
    secretCodec: {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain).toString("base64"),
      decrypt: (encoded) => safeStorage.decryptString(Buffer.from(encoded, "base64")),
    },
  });
  server = started.server;
  const localOrigin = `http://127.0.0.1:${started.port}`;

  // ---------- 自动更新 ----------
  let savedFeedUrl = "";
  try {
    const raw = JSON.parse(await readFile(updateSettingsFile, "utf8")) as { feedUrl?: string };
    savedFeedUrl = String(raw.feedUrl ?? "");
  } catch {
    savedFeedUrl = "";
  }

  let activeFeed: FeedTarget | null = null;
  const initialEnvUrl = String(process.env.WEFT_UPDATE_URL ?? "").trim();
  const initialFeedRaw = initialEnvUrl || savedFeedUrl;
  if (initialFeedRaw) activeFeed = parseFeedInput(initialFeedRaw);

  const defaultLabel = `GitHub ${DEFAULT_GITHUB.owner}/${DEFAULT_GITHUB.repo}`;
  const updateState: UpdateState = {
    status: "idle",
    currentVersion: app.getVersion(),
    isPortable,
    feedUrl: activeFeed?.url ?? "",
    feedLabel: activeFeed?.label ?? defaultLabel,
    manualCheck: false,
  };

  const publishUpdate = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("update:state", { ...updateState });
  };

  const applyFeedToUpdater = () => {
    if (activeFeed?.github) {
      autoUpdater.setFeedURL({ provider: "github", owner: activeFeed.github.owner, repo: activeFeed.github.repo });
    } else if (activeFeed) {
      autoUpdater.setFeedURL({ provider: "generic", url: activeFeed.url });
    } else {
      autoUpdater.setFeedURL({ provider: "github", owner: DEFAULT_GITHUB.owner, repo: DEFAULT_GITHUB.repo });
    }
  };

  applyFeedToUpdater();
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;

  autoUpdater.on("checking-for-update", () => {
    updateState.status = "checking";
    updateState.message = undefined;
    publishUpdate();
  });
  autoUpdater.on("update-available", (info) => {
    updateState.status = "available";
    updateState.latestVersion = info.version;
    updateState.percent = 0;
    updateState.message = `发现新版本 v${info.version}`;
    updateState.releaseNotes = typeof info.releaseNotes === "string" ? info.releaseNotes.slice(0, 2000) : "";
    publishUpdate();
  });
  autoUpdater.on("update-not-available", (info) => {
    updateState.status = "not-available";
    updateState.latestVersion = info.version;
    updateState.message = "当前已是最新版本";
    publishUpdate();
  });
  autoUpdater.on("download-progress", (p) => {
    updateState.status = "downloading";
    updateState.percent = Math.round(p.percent);
    updateState.message = `正在下载 v${updateState.latestVersion ?? ""}（${Math.round(p.percent)}%）`;
    publishUpdate();
  });
  autoUpdater.on("update-downloaded", (info) => {
    updateState.status = "downloaded";
    updateState.latestVersion = info.version;
    updateState.percent = 100;
    updateState.message = `v${info.version} 已下载完成，重启后生效`;
    publishUpdate();
  });
  autoUpdater.on("error", (err) => {
    updateState.status = "error";
    updateState.message = `检查/下载更新失败：${String(err?.message ?? err).slice(0, 260)}`;
    publishUpdate();
  });

  const checkUpdates = async (manual: boolean) => {
    updateState.manualCheck = manual;
    if (isDev && !activeFeed) {
      updateState.status = "error";
      updateState.message = "开发模式默认不启用安装器自更新；请运行打包后的安装版测试。";
      publishUpdate();
      return { ...updateState };
    }

    if (isPortable) {
      // 便携版不经过安装器，手动比对 latest.yml，引导下载新包
      const target = activeFeed ?? {
        url: `https://github.com/${DEFAULT_GITHUB.owner}/${DEFAULT_GITHUB.repo}/releases/latest/download`,
        label: defaultLabel,
      };
      updateState.status = "checking";
      updateState.message = undefined;
      publishUpdate();
      try {
        const res = await fetch(`${target.url}/latest.yml`, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`更新清单返回 HTTP ${res.status}`);
        const yml = await res.text();
        const versionMatch = yml.match(/^version:\s*['"]?([^'"\r\n]+)['"]?\s*$/m);
        if (!versionMatch) throw new Error("latest.yml 中缺少 version 字段");
        const latest = versionMatch[1].trim();
        updateState.latestVersion = latest;
        if (compareVersion(latest, app.getVersion()) > 0) {
          updateState.status = "available";
          updateState.message = `发现新版本 v${latest}（便携版请下载新包替换）`;
        } else {
          updateState.status = "not-available";
          updateState.message = "当前已是最新版本";
        }
      } catch (error) {
        updateState.status = "error";
        updateState.message = `便携版检查更新失败：${(error as Error).message.slice(0, 200)}`;
      }
      publishUpdate();
      return { ...updateState };
    }

    applyFeedToUpdater();
    try {
      await autoUpdater.checkForUpdates();
    } catch (error) {
      updateState.status = "error";
      updateState.message = `检查更新失败：${(error as Error).message.slice(0, 200)}`;
      publishUpdate();
    }
    return { ...updateState };
  };

  ipcMain.handle("app:info", () => ({
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    isPortable,
    platform: process.platform,
  }));

  ipcMain.handle("update:get-state", () => ({ ...updateState }));
  ipcMain.handle("update:check", (_e, manual = true) => checkUpdates(Boolean(manual)));
  ipcMain.handle("update:download", async () => {
    if (isPortable) {
      const url = activeFeed?.url.startsWith("https://github.com/")
        ? activeFeed.url.replace(/\/releases\/latest\/download$/, "/releases/latest")
        : (activeFeed?.url ?? `https://github.com/${DEFAULT_GITHUB.owner}/${DEFAULT_GITHUB.repo}/releases/latest`);
      await shell.openExternal(url);
      return { ok: true, openedExternal: true };
    }
    await autoUpdater.downloadUpdate();
    return { ok: true };
  });
  ipcMain.handle("update:install", () => {
    if (isPortable) return { ok: false };
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return { ok: true };
  });
  ipcMain.handle("update:set-feed", async (_e, raw: unknown) => {
    const value = String(raw ?? "").trim();
    const next = value ? parseFeedInput(value) : null;
    activeFeed = next;
    savedFeedUrl = value;
    await writeFile(updateSettingsFile, JSON.stringify({ feedUrl: value }, null, 2), "utf8");
    applyFeedToUpdater();
    updateState.feedUrl = next?.url ?? "";
    updateState.feedLabel = next?.label ?? defaultLabel;
    updateState.status = "idle";
    updateState.message = next ? `已切换更新源：${next.label}` : "已恢复默认 GitHub 更新源";
    publishUpdate();
    return { ...updateState };
  });

  ipcMain.handle("shell:open-external", async (_e, rawUrl: unknown) => {
    const url = String(rawUrl ?? "");
    if (!/^https?:\/\//i.test(url)) throw new Error("只允许打开 http(s) 链接");
    await shell.openExternal(url);
  });

  ipcMain.handle("harness:pick-directory", async () => {
    const options = {
      title: "选择 Weft 可工作的项目目录",
      properties: ["openDirectory" as const],
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  ipcMain.handle("harness:set-api-key", async (_event, rawKey: unknown) => {
    const key = String(rawKey ?? "").trim();
    if (!key || key.length > 500) throw new Error("请输入有效的 API Key");
    const current = await loadConfig(configFile);
    process.env[current.model.apiKeyEnv] = key;
    return { ok: true, envName: current.model.apiKeyEnv };
  });

  mainWindow = new BrowserWindow({
    title: "Weft · 织纬",
    width: 1480,
    height: 940,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: "#0d1017",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, "../../electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
    if (app.isPackaged) {
      setTimeout(() => void checkUpdates(false), 10_000);
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(localOrigin)) event.preventDefault();
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: "Weft",
      submenu: [
        {
          label: "检查更新…",
          click: () => void checkUpdates(true),
        },
        { type: "separator" },
        { role: "quit", label: "退出" },
      ],
    },
    { label: "视图", submenu: [{ role: "reload", label: "重新加载" }, { role: "toggleDevTools", label: "开发者工具" }, { role: "togglefullscreen", label: "全屏" }] },
    { label: "窗口", submenu: [{ role: "minimize", label: "最小化" }, { role: "close", label: "关闭" }] },
  ]));

  await mainWindow.loadURL(localOrigin);
}

void app.whenReady().then(createClient).catch((error) => {
  dialog.showErrorBox("Weft 启动失败", String(error?.stack ?? error));
  app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) void createClient();
});
app.on("before-quit", () => {
  server?.closeAllConnections();
  server?.close();
});
app.on("window-all-closed", () => app.quit());
