/* preload.js - bridge między overlay.html a Electron main process
 * bezpieczny sposób na dostęp do Node.js APIs
 */

const { contextBridge, ipcRenderer } = require("electron");

// expose safe API do overlay.html
contextBridge.exposeInMainWorld("electronAPI", {
  readLogFile: () => ipcRenderer.invoke("read-log-file"),
});

