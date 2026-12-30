const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
  platform: process.platform,
  isDesktop: true,
  pickDirectory: () => ipcRenderer.invoke("harness:pick-directory"),
  setApiKey: (key) => ipcRenderer.invoke("harness:set-api-key", key),
  appInfo: () => ipcRenderer.invoke("app:info"),
  openExternal: (url) => ipcRenderer.invoke("shell:open-external", url),
  updates: {
    getState: () => ipcRenderer.invoke("update:get-state"),
    check: (manual = true) => ipcRenderer.invoke("update:check", manual),
    download: () => ipcRenderer.invoke("update:download"),
    install: () => ipcRenderer.invoke("update:install"),
    setFeed: (url) => ipcRenderer.invoke("update:set-feed", url),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on("update:state", listener);
      return () => ipcRenderer.removeListener("update:state", listener);
    },
  },
});
