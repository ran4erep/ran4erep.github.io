/* eslint-disable no-undef */
/*
 * NetHack 5.0 WebAssembly Web Worker
 * - Runs the compiled NetHack 5.0 C engine completely client-side (no server).
 * - Uses Asyncify Promise suspension on input so idle CPU usage is 0%.
 * - Persists /gamedir/save via Emscripten IDBFS (IndexedDB) and mirrors
 *   record/logfile/xlogfile into a small IndexedDB store.
 * - Requires NO COOP/COEP headers (works on GitHub Pages, Netlify, S3, etc.).
 */

const SAVE_DIR = '/gamedir/save';
const META_DB_NAME = 'nethack_meta_v1';
const META_STORE = 'files';
const META_FILES = ['record', 'logfile', 'xlogfile'];

const baseUrl = self.location.href.slice(0, self.location.href.lastIndexOf('/') + 1);

let inputQueue = [];
let inputWaiter = null;
let rawLines = [];
let exitedSent = false;
let syncingPromise = null;
let runtimeReady = false;
let fsMounted = false;
let pendingStartParams = null;

function pushInput(line) {
  if (inputWaiter) {
    const resolve = inputWaiter;
    inputWaiter = null;
    resolve(line);
  } else {
    inputQueue.push(line);
  }
}

function readInputLine() {
  if (inputQueue.length > 0) {
    return Promise.resolve(inputQueue.shift());
  }
  return new Promise((resolve) => {
    inputWaiter = resolve;
  });
}

function openMetaDB() {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(META_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch (err) {
      reject(err);
    }
  });
}

async function loadMetaFiles(FS) {
  let db;
  try {
    db = await openMetaDB();
    await new Promise((resolve) => {
      const tx = db.transaction(META_STORE, 'readonly');
      const store = tx.objectStore(META_STORE);
      for (const name of META_FILES) {
        const req = store.get(name);
        req.onsuccess = () => {
          const val = req.result;
          if (val && val.byteLength !== undefined) {
            try {
              FS.writeFile('/gamedir/' + name, new Uint8Array(val));
            } catch {
              // Ignore read-only errors
            }
          }
        };
      }
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  } catch {
    // IndexedDB unavailable (private mode, etc.)
  } finally {
    if (db) db.close();
  }
}

async function saveMetaFiles(FS) {
  let db;
  try {
    db = await openMetaDB();
    await new Promise((resolve) => {
      const tx = db.transaction(META_STORE, 'readwrite');
      const store = tx.objectStore(META_STORE);
      for (const name of META_FILES) {
        try {
          const data = FS.readFile('/gamedir/' + name);
          if (data && data.byteLength >= 0) {
            store.put(data.slice().buffer, name);
          }
        } catch {
          // File may not exist yet
        }
      }
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  } catch {
    // Ignore storage errors
  } finally {
    if (db) db.close();
  }
}

function listSaveFiles(FS) {
  try {
    return FS.readdir(SAVE_DIR).filter((f) => f !== '.' && f !== '..');
  } catch {
    return [];
  }
}

function notifySaveFiles(FS) {
  self.postMessage({ t: 'saveFiles', files: listSaveFiles(FS) });
}

function syncFs(FS, populate) {
  return new Promise((resolve) => {
    try {
      FS.syncfs(populate, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function syncSaveToIDB() {
  if (!runtimeReady || !fsMounted) return;
  if (syncingPromise) {
    await syncingPromise;
  }
  const FS = self.Module.FS;
  syncingPromise = (async () => {
    await syncFs(FS, false);
    await saveMetaFiles(FS);
    notifySaveFiles(FS);
  })();
  try {
    await syncingPromise;
  } finally {
    syncingPromise = null;
  }
}

function removeSaveFor(FS, playerName) {
  const suffix = String(playerName || '').toLowerCase();
  if (!suffix) return;
  for (const f of listSaveFiles(FS)) {
    if (f.toLowerCase().endsWith(suffix)) {
      try {
        FS.unlink(SAVE_DIR + '/' + f);
      } catch {
        // ignore
      }
    }
  }
}

function clearStaleLocks(FS) {
  try {
    for (const f of FS.readdir('/gamedir')) {
      if (/^[a-z]lock\.\d+$/.test(f) || /^[A-Za-z0-9_-]+\.\d+$/.test(f)) {
        try {
          const st = FS.stat('/gamedir/' + f);
          if (FS.isFile(st.mode) && st.size <= 16) {
            FS.unlink('/gamedir/' + f);
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

function bootNetHack(params) {
  pendingStartParams = params;
  const optionsStr = String(params.optionsStr || '');
  const playerName = String(params.name || 'Hero');
  const forceNew = Boolean(params.forceNew);

  self.Module = {
    locateFile(path) {
      return baseUrl + path;
    },
    print() {
      // Suppress raw stdout (protocol lines go directly via onProtoLine)
    },
    printErr() {
      // Suppress noisy stderr
    },
    preRun: [
      function setEnv() {
        try {
          if (typeof ENV !== 'undefined' && ENV) {
            ENV.NETHACKOPTIONS = optionsStr;
            ENV.USER = playerName;
            ENV.LOGNAME = playerName;
            ENV.HOME = '/gamedir';
          }
        } catch {
          // ignore if ENV unavailable
        }
      },
    ],
    onProtoLine(jsonStr) {
      try {
        const ev = JSON.parse(jsonStr);
        if (ev.t === 'raw') {
          rawLines.push(String(ev.s || ''));
          if (rawLines.length > 120) {
            rawLines.splice(0, rawLines.length - 120);
          }
        } else if (ev.t === 'exit') {
          exitedSent = true;
          ev.rawLines = rawLines;
          self.postMessage({ t: 'ev', ev });
          void syncSaveToIDB().then(() => {
            self.postMessage({ t: 'closed', rawLines });
          });
          return;
        }
        self.postMessage({ t: 'ev', ev });
      } catch {
        // Ignore malformed JSON line
      }
    },
    readInputLine,
    syncFS: syncSaveToIDB,
    onExit(status) {
      if (exitedSent) return;
      exitedSent = true;
      void syncSaveToIDB().then(() => {
        self.postMessage({
          t: 'ev',
          ev: {
            t: 'exit',
            msg: status === 0 ? '' : `Процесс NetHack завершился (код ${status}).`,
            rawLines,
          },
        });
        self.postMessage({ t: 'closed', rawLines });
      });
    },
    onAbort(reason) {
      if (exitedSent) return;
      exitedSent = true;
      self.postMessage({
        t: 'ev',
        ev: { t: 'exit', msg: 'WASM аварийно завершился: ' + String(reason || ''), rawLines },
      });
      self.postMessage({ t: 'closed', rawLines });
    },
    onRuntimeInitialized: async function initAndRun() {
      runtimeReady = true;
      const FS = self.Module.FS;
      const IDBFS = self.Module.IDBFS;
      try {
        FS.mkdir('/gamedir');
      } catch {
        // already exists
      }
      try {
        FS.mkdir(SAVE_DIR);
      } catch {
        // already exists
      }
      try {
        FS.mount(IDBFS, {}, SAVE_DIR);
        fsMounted = true;
        await syncFs(FS, true);
      } catch {
        fsMounted = false;
      }
      await loadMetaFiles(FS);
      clearStaleLocks(FS);

      if (forceNew) {
        removeSaveFor(FS, playerName);
        if (fsMounted) {
          await syncFs(FS, false);
        }
      }
      notifySaveFiles(FS);

      self.postMessage({ t: 'ready' });

      try {
        self.Module.callMain(['-u', playerName]);
      } catch (err) {
        // Asyncify unwind throws 'unwind' (string or object) when pausing for input — completely normal!
        if (err === 'unwind') return;
        const status = err && typeof err.status === 'number' ? err.status : null;
        if (!exitedSent && status !== 0) {
          exitedSent = true;
          await syncSaveToIDB();
          self.postMessage({
            t: 'ev',
            ev: {
              t: 'exit',
              msg: status !== null ? `Процесс NetHack завершился (код ${status}).` : String(err || ''),
              rawLines,
            },
          });
          self.postMessage({ t: 'closed', rawLines });
        }
      }
    },
  };

  try {
    importScripts(baseUrl + 'nethack.js');
  } catch (err) {
    self.postMessage({
      t: 'error',
      message: 'Не удалось загрузить модуль NetHack WASM: ' + String(err && err.message ? err.message : err),
    });
  }
}

self.onmessage = (e) => {
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;
  switch (msg.t) {
    case 'start':
      if (!pendingStartParams) {
        bootNetHack(msg);
      }
      break;
    case 'input':
      if (typeof msg.cmd === 'string') {
        pushInput(msg.cmd);
      }
      break;
    case 'stop':
      pushInput(null);
      break;
    case 'sync':
      syncSaveToIDB();
      break;
    default:
      break;
  }
};
