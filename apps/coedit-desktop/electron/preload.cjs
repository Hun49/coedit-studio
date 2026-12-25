const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("coeditDesktop", {
  platform: process.platform,
  getEngineConnection: () => ipcRenderer.invoke("coedit:get-engine"),
  pickMediaFiles: () => ipcRenderer.invoke("coedit:pick-media"),
  pickApplication: () => ipcRenderer.invoke("coedit:pick-app"),
  pickWorkspaceFolder: () => ipcRenderer.invoke("coedit:pick-workspace"),
  commitWorkspaceFolder: (folder) => ipcRenderer.invoke("coedit:commit-workspace", folder),
  getPathsForFiles: (files) => {
    try {
      const paths = [...(files || [])].map((f) => webUtils.getPathForFile(f)).filter(Boolean);
      if (paths.length > 0) {
        ipcRenderer.sendSync("coedit:authorize-drop-paths", paths);
      }
      return paths;
    } catch {
      return [];
    }
  },
  revealInFolder: (absPath) => ipcRenderer.invoke("coedit:reveal-path", absPath),
  openPath: (absPath) => ipcRenderer.invoke("coedit:open-path", absPath),
  openSystemPrivacy: (url) => ipcRenderer.invoke("coedit:open-system-privacy", url),
  installUpdate: (absPath) => ipcRenderer.invoke("coedit:install-update", absPath),
  copyText: (text) => ipcRenderer.invoke("coedit:copy-text", String(text || "")),
  windowControls: {
    minimize: () => ipcRenderer.invoke("coedit:win-minimize"),
    maximizeOrRestore: () => ipcRenderer.invoke("coedit:win-toggle-max"),
    close: () => ipcRenderer.invoke("coedit:win-close"),
  },
});
