/*
 * FGP same-origin FFmpeg worker.
 * Protocol-compatible with @ffmpeg/ffmpeg 0.12.15.
 * This file is intentionally hosted with the game so the browser never
 * redirects the top-level worker script to a third-party CDN.
 */
import { FFMessageType } from "./const.js";
import {
  ERROR_UNKNOWN_MESSAGE_TYPE,
  ERROR_NOT_LOADED,
  ERROR_IMPORT_FAILURE
} from "./errors.js";

let ffmpeg = null;
let queue = Promise.resolve();

const sendEvent = (type, data) => self.postMessage({ type, data });

async function loadCore({ coreURL, wasmURL }) {
  if (!coreURL) throw ERROR_IMPORT_FAILURE;

  // The core is fetched as a same-origin Blob URL by the game page, then
  // imported from this same-origin module worker. Use the ESM core build.
  const coreModule = await import(/* @vite-ignore */ coreURL);
  const createFFmpegCore = coreModule && coreModule.default;
  if (typeof createFFmpegCore !== "function") throw ERROR_IMPORT_FAILURE;

  const resolvedWasmURL = wasmURL || coreURL.replace(/\.js(?:[?#].*)?$/, ".wasm");
  const workerURL = coreURL.replace(/\.js$/g, ".worker.js");
  const mainScriptUrlOrBlob =
    coreURL + "#" + btoa(JSON.stringify({ wasmURL: resolvedWasmURL, workerURL }));

  ffmpeg = await createFFmpegCore({ mainScriptUrlOrBlob });
  ffmpeg.setLogger((data) => sendEvent(FFMessageType.LOG, data));
  ffmpeg.setProgress((data) => sendEvent(FFMessageType.PROGRESS, data));
  return true;
}

function execute({ args, timeout = -1 }) {
  ffmpeg.setTimeout(timeout);
  try {
    ffmpeg.exec(...args);
    return ffmpeg.ret;
  } finally {
    ffmpeg.reset();
  }
}

function executeProbe({ args, timeout = -1 }) {
  ffmpeg.setTimeout(timeout);
  try {
    ffmpeg.ffprobe(...args);
    return ffmpeg.ret;
  } finally {
    ffmpeg.reset();
  }
}

function handleMessage({ id, type, data = {} }) {
  if (type !== FFMessageType.LOAD && !ffmpeg) throw ERROR_NOT_LOADED;

  switch (type) {
    case FFMessageType.LOAD:
      return loadCore(data);
    case FFMessageType.EXEC:
      return execute(data);
    case FFMessageType.FFPROBE:
      return executeProbe(data);
    case FFMessageType.WRITE_FILE:
      ffmpeg.FS.writeFile(data.path, data.data);
      return true;
    case FFMessageType.READ_FILE:
      return ffmpeg.FS.readFile(data.path, { encoding: data.encoding || "binary" });
    case FFMessageType.DELETE_FILE:
      ffmpeg.FS.unlink(data.path);
      return true;
    case FFMessageType.RENAME:
      ffmpeg.FS.rename(data.oldPath, data.newPath);
      return true;
    case FFMessageType.CREATE_DIR:
      ffmpeg.FS.mkdir(data.path);
      return true;
    case FFMessageType.LIST_DIR:
      return ffmpeg.FS.readdir(data.path).map((name) => {
        const stat = ffmpeg.FS.stat(data.path + "/" + name);
        return { name, isDir: ffmpeg.FS.isDir(stat.mode) };
      });
    case FFMessageType.DELETE_DIR:
      ffmpeg.FS.rmdir(data.path);
      return true;
    default:
      throw ERROR_UNKNOWN_MESSAGE_TYPE;
  }
}

async function processMessage(event) {
  const message = event.data || {};
  const { id, type, data } = message;
  try {
    const result = await handleMessage({ id, type, data });
    const transfer = [];
    if (
      result instanceof Uint8Array &&
      result.buffer instanceof ArrayBuffer &&
      result.byteOffset === 0 &&
      result.byteLength === result.buffer.byteLength
    ) {
      transfer.push(result.buffer);
    }
    self.postMessage({ id, type, data: result }, transfer);
  } catch (error) {
    const messageText = error && error.message ? error.message : String(error);
    self.postMessage({ id, type: FFMessageType.ERROR, data: messageText });
  }
}

self.onmessage = (event) => {
  queue = queue.then(() => processMessage(event)).catch((error) => {
    console.error("FGP FFmpeg worker queue failed:", error);
  });
};
