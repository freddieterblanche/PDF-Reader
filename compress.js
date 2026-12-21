/* Lossless PDF compression (v3.18). Runs in a worker thread so the app stays responsive.
   Every JPEG image keeps its exact pixels: jpegopt only rebuilds the Huffman tables.
   Identical images and streams are stored once, and objects are packed into compressed object streams. */
const { parentPort, workerData } = require("worker_threads");
const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const PDFLib = require(path.join(__dirname, "src", "pdf-lib.min.js"));
const { PDFDocument, PDFRawStream, PDFName, PDFArray, PDFRef, PDFDict } = PDFLib;

function optimiseJpegs(exe, list) {
  return new Promise((resolve, reject) => {
    if (!list.length) return resolve([]);
    const p = spawn(exe, [], { windowsHide: true });
    const out = []; let buf = Buffer.alloc(0), done = 0;
    p.on("error", reject);
    p.stdout.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const n = buf.readUInt32LE(0);
        if (buf.length < 4 + n) break;
        out.push(buf.subarray(4, 4 + n)); buf = buf.subarray(4 + n); done++;
        if (done % 50 === 0) parentPort.postMessage({ progress: done / list.length });
      }
    });
    p.on("close", code => out.length === list.length ? resolve(out) : reject(new Error("Image optimiser stopped (" + code + ")")));
    (async () => {
      for (const b of list) {
        const h = Buffer.alloc(4); h.writeUInt32LE(b.length, 0);
        if (!p.stdin.write(h) || !p.stdin.write(Buffer.from(b.buffer, b.byteOffset, b.length))) await new Promise(r => p.stdin.once("drain", r));
      }
      p.stdin.end();
    })().catch(reject);
  });
}

function isPlainDct(dict) {
  const f = dict.get(PDFName.of("Filter"));
  if (f === PDFName.of("DCTDecode")) return true;
  return f instanceof PDFArray && f.size() === 1 && f.get(0) === PDFName.of("DCTDecode");
}

(async () => {
  try {
    const { bytes, exe } = workerData;
    const doc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
    const ctx = doc.context;
    const objs = ctx.enumerateIndirectObjects();
    const jpegs = [];
    for (const [ref, obj] of objs) if (obj instanceof PDFRawStream && isPlainDct(obj.dict)) jpegs.push([ref, obj]);
    const opt = await optimiseJpegs(exe, jpegs.map(([, o]) => o.contents));
    jpegs.forEach(([ref, o], i) => { if (opt[i].length < o.contents.length) ctx.assign(ref, PDFRawStream.of(o.dict, new Uint8Array(opt[i]))); });

    // Store identical streams once (common in court-online and scanned bundles)
    const seen = new Map(), remap = new Map();
    for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      const key = crypto.createHash("sha1").update(obj.dict.toString()).update(obj.contents).digest("hex");
      const first = seen.get(key);
      if (first) remap.set(ref, first); else seen.set(key, ref);
    }
    if (remap.size) {
      const fix = v => {
        if (v instanceof PDFRef) return remap.get(v) || v;
        if (v instanceof PDFArray) { for (let i = 0; i < v.size(); i++) v.set(i, fix(v.get(i))); return v; }
        if (v instanceof PDFDict) { for (const [k, x] of v.entries()) v.set(k, fix(x)); return v; }
        return v;
      };
      for (const [, obj] of ctx.enumerateIndirectObjects()) {
        if (obj instanceof PDFDict || obj instanceof PDFArray) fix(obj);
        else if (obj && obj.dict instanceof PDFDict) fix(obj.dict);
      }
      for (const ref of remap.keys()) ctx.delete(ref);
    }
    parentPort.postMessage({ progress: 1 });
    const out = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false, objectsPerTick: 2000 });
    parentPort.postMessage({ result: out }, [out.buffer]);
  } catch (e) {
    parentPort.postMessage({ error: (e && e.message) || String(e) });
  }
})();
