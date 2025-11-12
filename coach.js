#!/usr/bin/env node
/* coach.js - League of Legends Arena live coach
 * Node 18+, single file, run with: node coach.js
 */

"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

// --- Config ----

// LoL Live Client API endpoints
const API_URL =
  process.env.LOL_ALLGAMEDATA_URL ||
  "https://127.0.0.1:2999/liveclientdata/allgamedata";
const ACTIVE_PLAYER_URL =
  process.env.LOL_ACTIVEPLAYER_URL ||
  "https://127.0.0.1:2999/liveclientdata/activeplayer";

// Poll interval in ms
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 5000;

// Log file path
const LOG_FILE =
  process.env.COACH_LOG_FILE || path.join(process.cwd(), "coach.log");

// Data Dragon
const DDRAGON_BASE = "https://ddragon.leagueoflegends.com";

// Suggestion cooldowns
const SUGGESTION_COOLDOWNS = {
  itemization: 30_000,
  target_priority: 60_000,
  positioning: 45_000,
};

// HTTPS agent to ignore self-signed cert from LoL client
const insecureAgent = new https.Agent({
  rejectUnauthorized: false,
});

// --- State ----

let gameStarted = false;
let localPlayerName = null;
let lastSnapshot = null;
let lastSuggestionTime = {
  itemization: 0,
  target_priority: 0,
  positioning: 0,
};

let itemNames = {};
let itemNamesLoaded = false;
let itemNamesLoading = null;

// OpenAI
let openaiClient = null;
let openaiEnabled = false;

// --- Logging helpers ----

function clearLog() {
  try {
    // wyczyść log gdy zaczyna się nowa gra
    fs.writeFileSync(LOG_FILE, "", "utf8");
  } catch (err) {
    console.error("[coach] Failed to clear log:", err.message || err);
  }
}

function appendLog(line) {
  try {
    fs.appendFileSync(LOG_FILE, line + "\n", "utf8");
  } catch (err) {
    console.error("[coach] Failed to write log:", err.message || err);
  }
}

function formatTime(date) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

// --- HTTP helpers ----

/**
 * Simple JSON fetcher using http/https + optional agent.
 */
function fetchJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    try {
      const u = new URL(url);
      const isHttps = u.protocol === "https:";
      const lib = isHttps ? https : http;

      const reqOptions = {
        method: options.method || "GET",
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        headers: Object.assign(
          { Accept: "application/json" },
          options.headers || {}
        ),
        agent: options.agent,
      };

      const req = lib.request(reqOptions, (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            if (!data) {
              return resolve(null);
            }
            try {
              const json = JSON.parse(data);
              resolve(json);
            } catch (err) {
              reject(new Error(`Invalid JSON from ${url}: ${err.message}`));
            }
          } else if (res.statusCode === 404) {
            resolve(null);
          } else {
            reject(
              new Error(
                `HTTP ${res.statusCode} from ${url} - body length ${data.length}`
              )
            );
          }
        });
      });

      req.on("error", (err) => {
        reject(err);
      });

      req.setTimeout(options.timeout || 3000, () => {
        req.destroy(new Error(`Request timeout for ${url}`));
      });

      if (options.body) {
        req.write(options.body);
      }

      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

async function fetchGameData() {
  try {
    return await fetchJson(API_URL, { agent: insecureAgent });
  } catch (err) {
    console.warn("[coach] Failed to fetch allgamedata:", err.message || err);
    return null;
  }
}

async function fetchActivePlayer() {
  try {
    return await fetchJson(ACTIVE_PLAYER_URL, { agent: insecureAgent });
  } catch (err) {
    // This often fails between games, so just warn quietly
    return null;
  }
}

// --- Data Dragon: items cache ----

async function loadItemNames() {
  if (itemNamesLoaded) return itemNames;
  if (itemNamesLoading) return itemNamesLoading;

  itemNamesLoading = (async () => {
    try {
      const versions = await fetchJson(`${DDRAGON_BASE}/api/versions.json`, {
        timeout: 5000,
      });
      if (!Array.isArray(versions) || versions.length === 0) {
        throw new Error("No versions from Data Dragon");
      }
      const latest = versions[0];
      const itemsJson = await fetchJson(
        `${DDRAGON_BASE}/cdn/${latest}/data/en_US/item.json`,
        { timeout: 8000 }
      );
      const data = itemsJson && itemsJson.data;
      if (!data) {
        throw new Error("No item data");
      }

      const map = {};
      for (const [id, info] of Object.entries(data)) {
        map[id] = info.name;
      }
      itemNames = map;
      itemNamesLoaded = true;
      console.log(
        `[coach] Loaded ${Object.keys(itemNames).length} item names (DD v${latest})`
      );
      return itemNames;
    } catch (err) {
      console.warn(
        "[coach] Failed to load item names from Data Dragon:",
        err.message || err
      );
      itemNames = {};
      itemNamesLoaded = true;
      return itemNames;
    }
  })();

  return itemNamesLoading;
}

function getItemNameFromCache(id) {
  if (!id || id === 0) return null;
  const key = String(id);
  if (itemNames && itemNames[key]) {
    return itemNames[key];
  }
  return `Item${id}`;
}

// --- Snapshot helpers ----

function findLocalPlayerEntry(allPlayers, name) {
  if (!Array.isArray(allPlayers) || !name) return null;
  return (
    allPlayers.find(
      (p) =>
        p.summonerName === name ||
        p.riotIdGameName === name ||
        p.riotId === name
    ) || allPlayers.find((p) => p.summonerName === name)
  );
}

function buildEnemies(allPlayers, localName) {
  const enemies = [];
  if (!Array.isArray(allPlayers) || allPlayers.length === 0) return enemies;

  const local =
    findLocalPlayerEntry(allPlayers, localName) ||
    (allPlayers.length > 0 ? allPlayers[0] : null);
  const localTeam = local && local.team;

  for (const p of allPlayers) {
    if (!p) continue;
    if (localTeam && p.team === localTeam) continue;
    const summonerName = p.summonerName || p.riotIdGameName || "Unknown";
    enemies.push({
      summonerName,
      champion: p.championName || "Unknown",
      team: p.team || "UNKNOWN",
    });
  }

  return enemies;
}

function createPlayerSnapshot(gameData, activePlayer, localName) {
  if (!gameData) return null;
  const allPlayers = Array.isArray(gameData.allPlayers)
    ? gameData.allPlayers
    : [];
  const name =
    (activePlayer &&
      (activePlayer.summonerName ||
        activePlayer.riotIdGameName ||
        activePlayer.riotId)) ||
    localName ||
    (allPlayers[0] && allPlayers[0].summonerName) ||
    "Unknown";

  const playerFromAll = findLocalPlayerEntry(allPlayers, name);

  const champion =
    (playerFromAll && playerFromAll.championName) ||
    (activePlayer && activePlayer.championName) ||
    "Unknown";

  // Level
  const stats = (activePlayer && activePlayer.championStats) || {};
  const level =
    playerFromAll && typeof playerFromAll.level === "number"
      ? playerFromAll.level
      : typeof stats.level === "number"
      ? stats.level
      : 0;

  // Gold
  let gold = 0;
  if (activePlayer && typeof activePlayer.currentGold === "number") {
    gold = Math.round(activePlayer.currentGold);
  } else if (playerFromAll && typeof playerFromAll.gold === "number") {
    gold = Math.round(playerFromAll.gold);
  }

  // HP and mana (hp in % for suggestion logic)
  const hpCurrent = Math.round(
    stats.currentHealth ??
      stats.health ??
      stats.hp ??
      stats.currentHP ??
      0
  );
  const hpMaxRaw =
    stats.maxHealth ??
    stats.maxHP ??
    stats.healthMax ??
    stats.hpMax ??
    (hpCurrent || 1);
  const hpMax = Math.round(hpMaxRaw);
  const hpStr = `${hpCurrent}/${hpMax}`;
  const hpPercent = hpMax > 0 ? (hpCurrent / hpMax) * 100 : 100;

  const manaCurrent = Math.round(
    stats.resourceValue ??
      stats.mana ??
      stats.energy ??
      stats.currentResource ??
      0
  );
  const manaMax = Math.round(
    stats.resourceMax ?? stats.manaMax ?? stats.energyMax ?? 0
  );
  const manaStr = manaMax > 0 ? `${manaCurrent}/${manaMax}` : "0/0";

  // Ult cooldown
  const abilityR =
    (activePlayer && activePlayer.abilities && activePlayer.abilities.R) ||
    (playerFromAll && playerFromAll.abilities && playerFromAll.abilities.R) ||
    null;
  let ultCooldown = "UNKNOWN";
  if (abilityR && abilityR.cooldown != null) {
    const cdNum = Number(abilityR.cooldown);
    if (Number.isFinite(cdNum)) {
      ultCooldown = cdNum <= 0 ? "READY" : `${cdNum.toFixed(1)}s`;
    }
  }

  // Items from allPlayers (more stable)
  const itemObjs =
    (playerFromAll && Array.isArray(playerFromAll.items) && playerFromAll.items) ||
    [];
  const itemIds = [];
  const itemNamesHuman = [];
  for (const it of itemObjs) {
    if (!it || typeof it.itemID !== "number") continue;
    itemIds.push(it.itemID);
    if (itemNamesHuman.length < 6) {
      itemNamesHuman.push(getItemNameFromCache(it.itemID));
    }
  }

  return {
    name,
    champion,
    level,
    gold,
    hp: hpStr,
    hpPercent,
    mana: manaStr,
    ultCooldown,
    items: itemNamesHuman,
    itemIds,
  };
}

function importantItemsKey(snapshot) {
  return (snapshot.items || []).slice(0, 4).join("|");
}

function shouldLogSnapshot(current, prev) {
  if (!current) return false;
  if (!prev) return true;

  if (current.hp !== prev.hp) return true;
  if (current.level !== prev.level) return true;
  if (Math.abs(current.gold - prev.gold) >= 100) return true;
  if (current.ultCooldown !== prev.ultCooldown) return true;
  if (importantItemsKey(current) !== importantItemsKey(prev)) return true;

  return false;
}

function logSnapshot(snapshot) {
  if (!snapshot) return;
  const time = formatTime(new Date());
  const itemsStr =
    snapshot.items && snapshot.items.length
      ? snapshot.items.join("|")
      : "None";
  const line = `[${time}] HP:${snapshot.hp} Gold:${snapshot.gold} Lvl:${snapshot.level} Ult:${snapshot.ultCooldown} | Items: ${itemsStr}`;
  appendLog(line);
  console.log(line);
}

// --- Suggestion helpers ----

function shouldGenerateSuggestion(type, gameTime, snapshot, prevSnapshot) {
  if (!snapshot) return false;
  const now = Date.now();
  const last = lastSuggestionTime[type] || 0;
  const cd = SUGGESTION_COOLDOWNS[type] || 30_000;
  if (now - last < cd) return false;

  if (type === "itemization") {
    const itemsChanged =
      !prevSnapshot ||
      importantItemsKey(snapshot) !== importantItemsKey(prevSnapshot);
    if (snapshot.gold > 1000 || itemsChanged) return true;
    return false;
  }

  if (type === "target_priority") {
    // only after early game
    return typeof gameTime === "number" && gameTime > 20;
  }

  if (type === "positioning") {
    return snapshot.hpPercent < 50;
  }

  return false;
}

async function generateSuggestion(type, gameContext, client) {
  if (!client) return null;

  const typeLabel =
    type === "itemization"
      ? "itemization/build"
      : type === "target_priority"
      ? "target priority / focus order"
      : type === "positioning"
      ? "positioning / spacing"
      : type;

  const systemPrompt =
    "You are a concise League of Legends Arena coach. " +
    "Give short, practical tips in 1-3 sentences. " +
    "Do NOT explain your reasoning or add bullet points. " +
    "Always assume the player knows basic game terms.";

  const userPrompt =
    `Game mode: League of Legends Arena.\n` +
    `Suggestion type: ${type} (${typeLabel}).\n` +
    `Return ONE concise suggestion (1-3 sentences, plain text) of this type for the situation below.\n\n` +
    `Game context JSON:\n` +
    JSON.stringify(gameContext, null, 2);

  try {
    const completion = await client.chat.completions.create({
      model: "gpt-4.1-mini",
      max_tokens: 120,
      temperature: 0.7,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    });

    const text =
      completion &&
      completion.choices &&
      completion.choices[0] &&
      completion.choices[0].message &&
      completion.choices[0].message.content;

    if (!text) return null;
    return String(text).trim();
  } catch (err) {
    console.error("[coach] OpenAI error:", err.message || err);
    return null;
  }
}

// --- OpenAI init ----

function initOpenAI() {
  const apiKey =
    process.env.OPENAI_API_KEY || process.env.OPENAI_KEY || process.env.OAI_KEY;
  if (!apiKey) {
    console.log(
      "[coach] OpenAI disabled (no OPENAI_API_KEY). Only snapshots will be logged."
    );
    openaiEnabled = false;
    return;
  }

  let OpenAI;
  try {
    OpenAI = require("openai");
  } catch (err) {
    console.warn(
      "[coach] OpenAI npm package not found. Install it with `npm install openai` to enable suggestions."
    );
    openaiEnabled = false;
    return;
  }

  try {
    openaiClient = new OpenAI({ apiKey });
    openaiEnabled = true;
    console.log(
      "[coach] OpenAI enabled - suggestions (itemization / target_priority / positioning) will be generated."
    );
  } catch (err) {
    console.error("[coach] Failed to initialize OpenAI client:", err.message);
    openaiEnabled = false;
  }
}

// --- Main polling loop ----

async function tick() {
  const [gameData, activePlayer] = await Promise.all([
    fetchGameData(),
    fetchActivePlayer(),
  ]);

  const wasInGame = gameStarted;
  const gd = gameData && gameData.gameData;
  const gameTime =
    gd && typeof gd.gameTime === "number" ? gd.gameTime : null;
  const inGame = gd && typeof gd.gameTime === "number" && gd.gameTime > 0;

  if (inGame && !wasInGame) {
    gameStarted = true;

    // wyczyść log gdy zaczyna się nowa gra
    clearLog();

    const apName =
      (activePlayer &&
        (activePlayer.summonerName ||
          activePlayer.riotIdGameName ||
          activePlayer.riotId)) ||
      (gameData &&
        Array.isArray(gameData.allPlayers) &&
        gameData.allPlayers[0] &&
        gameData.allPlayers[0].summonerName) ||
      "Unknown";

    localPlayerName = apName;

    const mode = gd.gameMode || "UNKNOWN_MODE";
    const map =
      gd.mapName || gd.mapTerrain || gd.mapGameMode || "UNKNOWN_MAP";

    const line = `=== GAME STARTED === Mode:${mode} Map:${map} Player:${localPlayerName}`;
    appendLog(line);
    console.log(line);
  }

  // Detect game end
  if (!inGame && wasInGame) {
    const line = "=== GAME ENDED ===";
    appendLog(line);
    console.log(line);

    gameStarted = false;
    localPlayerName = null;
    lastSnapshot = null;
    lastSuggestionTime = {
      itemization: 0,
      target_priority: 0,
      positioning: 0,
    };
    return;
  }

  if (!inGame || !gd) {
    // No active game; chill.
    return;
  }

  // Ensure we know local player name
  if (!localPlayerName && activePlayer) {
    localPlayerName =
      activePlayer.summonerName ||
      activePlayer.riotIdGameName ||
      activePlayer.riotId ||
      localPlayerName;
  }

  // Load item names once (errors are handled inside)
  await loadItemNames();

  const prevSnapshot = lastSnapshot;
  const snapshot = createPlayerSnapshot(gameData, activePlayer, localPlayerName);
  if (!snapshot) return;

  const enemies = buildEnemies(gameData.allPlayers || [], snapshot.name);
  const gameMode = gd.gameMode || "UNKNOWN_MODE";

  if (shouldLogSnapshot(snapshot, prevSnapshot)) {
    logSnapshot(snapshot);
    lastSnapshot = snapshot;
  } else {
    // Still update lastSnapshot for suggestion triggers
    lastSnapshot = snapshot;
  }

  // Build minimal context
  const gameContext = {
    gameTime,
    gameMode,
    playerSnapshot: {
      name: snapshot.name,
      champion: snapshot.champion,
      level: snapshot.level,
      gold: snapshot.gold,
      hp: snapshot.hp,
      mana: snapshot.mana,
      ultCooldown: snapshot.ultCooldown,
      items: snapshot.items,
    },
    enemies,
  };

  if (!openaiEnabled || !openaiClient) {
    return;
  }

  const suggestionTypes = ["itemization", "target_priority", "positioning"];

  for (const type of suggestionTypes) {
    if (!shouldGenerateSuggestion(type, gameTime, snapshot, prevSnapshot)) {
      continue;
    }

    const suggestion = await generateSuggestion(
      type,
      gameContext,
      openaiClient
    );
    if (!suggestion) continue;

    lastSuggestionTime[type] = Date.now();

    const time = formatTime(new Date());
    const tag = type.toUpperCase();
    const line = `[${time}] [${tag}] ${suggestion}`;
    appendLog(line);
    console.log(line);
  }
}

// --- main() ----

async function main() {
  console.log("[coach] League of Legends Arena live coach starting...");
  console.log(`[coach] Log file: ${LOG_FILE}`);
  console.log(
    `[coach] Polling: ${API_URL} & ${ACTIVE_PLAYER_URL} every ${POLL_INTERVAL_MS}ms`
  );
  console.log(
    "[coach] Overlay usage: open overlay.html in a browser via 'npx serve .' or any static server so it can fetch coach.log"
  );

  initOpenAI();

  // Try loading Data Dragon items in background (no crash if it fails)
  loadItemNames().catch(() => {});

  appendLog(
    `=== COACH STARTED at ${new Date().toISOString()} (poll ${POLL_INTERVAL_MS}ms) ===`
  );

  let ticking = false;
  const intervalId = setInterval(async () => {
    if (ticking) return; // avoid overlapping ticks if API is slow
    ticking = true;
    try {
      await tick();
    } catch (err) {
      console.error("[coach] Tick error:", err.message || err);
    } finally {
      ticking = false;
    }
  }, POLL_INTERVAL_MS);

  const shutdown = (signal) => {
    console.log(`\n[coach] Caught ${signal}, shutting down...`);
    clearInterval(intervalId);
    appendLog(
      `=== COACH SHUTDOWN at ${new Date().toISOString()} (${signal}) ===`
    );
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[coach] Fatal error:", err.message || err);
  appendLog(
    `=== COACH CRASH at ${new Date().toISOString()} - ${err.message || err} ===`
  );
  process.exit(1);
});
