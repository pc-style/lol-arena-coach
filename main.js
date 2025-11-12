#!/usr/bin/env node
/* main.js - Electron main process dla LoL Arena Coach overlay
 * tworzy transparentne, zawsze na wierzchu okno które nakłada się na grę
 */

const { app, BrowserWindow, ipcMain, screen } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

let overlayWindow = null;
let coachProcess = null;

// ścieżka do loga
const LOG_FILE = path.join(app.getPath("userData"), "coach.log");
// upewnij się że katalog istnieje
const logDir = path.dirname(LOG_FILE);
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}

function createOverlayWindow() {
  // pobierz rozmiar głównego ekranu
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize;

  // małe okno tylko w rogu gdzie jest overlay content
  // overlay jest na right: 16px, bottom: 16px, max-width: 380px
  const overlayWidth = 420; // 380px content + padding
  const overlayHeight = 150; // jeszcze mniejsza wysokość - bardziej kompaktowe
  const overlayX = screenWidth - overlayWidth; // przyklej do prawej krawędzi
  const overlayY = screenHeight - overlayHeight; // przyklej do dolnej krawędzi

  overlayWindow = new BrowserWindow({
    width: overlayWidth,
    height: overlayHeight,
    x: overlayX,
    y: overlayY,
    transparent: true, // transparentne tło
    backgroundColor: "#00000000", // fully transparent background (RGBA)
    frame: false, // bez ramki
    alwaysOnTop: true, // zawsze na wierzchu
    skipTaskbar: true, // ukryj z taskbara
    resizable: false,
    movable: false,
    focusable: false, // nie może otrzymać focusu
    show: false, // nie pokazuj od razu, poczekaj aż będzie gotowe
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  // ładuj overlay.html
  overlayWindow.loadFile("overlay.html");

  // pokaż okno gdy będzie gotowe (graceful show)
  overlayWindow.once("ready-to-show", () => {
    overlayWindow.show();
    // ustaw click-through - klikanie przechodzi przez okno
    // forward: true pozwala na forwardowanie eventów do aplikacji pod spodem
    overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  });

  // devtools w trybie dev
  if (process.argv.includes("--dev")) {
    overlayWindow.webContents.once("did-finish-load", () => {
      overlayWindow.webContents.openDevTools();
    });
  }

  overlayWindow.on("closed", () => {
    overlayWindow = null;
  });
}

function startCoachProcess() {
  // uruchom coach.js jako child process
  const coachScript = path.join(__dirname, "coach.js");
  
  // ustaw zmienne środowiskowe dla coach.js
  const env = {
    ...process.env,
    COACH_LOG_FILE: LOG_FILE,
  };

  coachProcess = spawn("node", [coachScript], {
    env,
    stdio: "inherit", // przekieruj output do konsoli Electron
  });

  coachProcess.on("error", (err) => {
    console.error("[main] Failed to start coach process:", err);
  });

  coachProcess.on("exit", (code) => {
    console.log(`[main] Coach process exited with code ${code}`);
    coachProcess = null;
  });
}

// IPC handler dla czytania loga z overlay
ipcMain.handle("read-log-file", async () => {
  try {
    if (!fs.existsSync(LOG_FILE)) {
      return "";
    }
    const content = fs.readFileSync(LOG_FILE, "utf8");
    return content;
  } catch (err) {
    console.error("[main] Failed to read log file:", err);
    return "";
  }
});

app.whenReady().then(() => {
  console.log("[main] Electron app starting...");
  console.log(`[main] Log file: ${LOG_FILE}`);
  
  createOverlayWindow();
  startCoachProcess();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createOverlayWindow();
    }
  });
});

app.on("window-all-closed", () => {
  // na Windows/Linux zamykamy app gdy wszystkie okna zamknięte
  // na macOS app zostaje otwarte nawet bez okien
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  // zabij coach process przed zamknięciem
  if (coachProcess) {
    coachProcess.kill();
    coachProcess = null;
  }
});

// graceful shutdown
process.on("SIGINT", () => {
  if (coachProcess) {
    coachProcess.kill();
  }
  app.quit();
});

process.on("SIGTERM", () => {
  if (coachProcess) {
    coachProcess.kill();
  }
  app.quit();
});

