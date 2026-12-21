/* Lossless PDF compression (v3.18). Runs in a worker thread so the app stays responsive.
   Every JPEG image keeps its exact pixels: jpegopt only rebuilds the Huffman tables.
   Identical images and streams are stored once, and objects are packed into compressed object streams. */
const { parentPort, workerData } = require("worker_threads");
const { spawn } = require("child_process");
const crypto = require("crypto");
const path = require("path");
const PDFLib = require(path.join(__dirname, "src", "pdf-lib.min.js"));
const { PDFDocument, PDFRawStream, PDFName, PDFArray, PDFRef, PDFDict, PDFNumber, PDFStream } = PDFLib;

/* v3.19 Flatten, as Adobe does it: every comment, stamp, signature and form field that has an appearance
   is drawn into the page itself and the editable layer is removed. Links stay clickable. */
function flatten(doc) {
  const ctx = doc.context, N = PDFName.of;
  const num = v => (v instanceof PDFNumber ? v.asNumber() : Number(v && v.numberValue !== undefined ? v.numberValue : v) || 0);
  const nums = (arr, def) => { if (!(arr instanceof PDFArray)) return def; const out = []; for (let i = 0; i < arr.size(); i++) out.push(num(ctx.lookup(arr.get(i)))); return out; };
  let flat = 0, fields = 0, dropped = 0;
  for (const page of doc.getPages()) {
    const node = page.node, annots = node.lookup(N("Annots"));
    if (!(annots instanceof PDFArray) || !annots.size()) continue;
    const keep = [], ops = [];
    let xo = node.lookup(N("Resources"));
    if (!(xo instanceof PDFDict)) { xo = ctx.obj({}); node.set(N("Resources"), xo); }
    let xobjs = xo.lookup(N("XObject"));
    if (!(xobjs instanceof PDFDict)) { xobjs = ctx.obj({}); xo.set(N("XObject"), xobjs); }
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i), a = ctx.lookup(ref);
      if (!(a instanceof PDFDict)) continue;
      const sub = a.lookup(N("Subtype")), st = sub ? sub.asString() : "";
      if (st === "/Link") { keep.push(ref); continue; }
      if (st === "/Popup") { dropped++; continue; }
      const flags = num(a.lookup(N("F")));
      if ((flags & 2) || ((flags & 32) && !(flags & 4))) { dropped++; continue; }   // hidden, or not shown on screen
      let ap = a.lookup(N("AP")); ap = ap instanceof PDFDict ? ap.lookup(N("N")) : null;
      if (ap instanceof PDFDict && !(ap instanceof PDFStream)) { const as = a.lookup(N("AS")); ap = as ? ap.lookup(as) : null; }
      if (!(ap instanceof PDFStream)) { if (st === "/Widget") { dropped++; continue; } keep.push(ref); continue; }
      const rect = nums(a.lookup(N("Rect")), null); if (!rect) { dropped++; continue; }
      const [rx1, ry1, rx2, ry2] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
      const bb = nums(ap.dict.lookup(N("BBox")), [0, 0, 1, 1]), m = nums(ap.dict.lookup(N("Matrix")), [1, 0, 0, 1, 0, 0]);
      const pts = [[bb[0], bb[1]], [bb[2], bb[1]], [bb[0], bb[3]], [bb[2], bb[3]]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
      const xmin = Math.min(...pts.map(p => p[0])), xmax = Math.max(...pts.map(p => p[0])), ymin = Math.min(...pts.map(p => p[1])), ymax = Math.max(...pts.map(p => p[1]));
      if (xmax - xmin <= 0 || ymax - ymin <= 0) { dropped++; continue; }
      const sx = (rx2 - rx1) / (xmax - xmin), sy = (ry2 - ry1) / (ymax - ymin), tx = rx1 - xmin * sx, ty = ry1 - ymin * sy;
      ap.dict.set(N("Type"), N("XObject")); ap.dict.set(N("Subtype"), N("Form"));
      const apRef = ctx.getObjectRef(ap) || ctx.register(ap);
      const name = "PRFlat" + page.ref.objectNumber + "_" + i;
      xobjs.set(N(name), apRef);
      const f = v => Number(v.toFixed(4));
      ops.push("q " + [sx, 0, 0, sy, tx, ty].map(f).join(" ") + " cm /" + name + " Do Q");
      if (st === "/Widget") fields++; else flat++;
    }
    if (ops.length) {
      const start = ctx.register(ctx.flateStream("q\n")), end = ctx.register(ctx.flateStream("\nQ\n" + ops.join("\n") + "\n"));
      node.wrapContentStreams(start, end);
    }
    if (keep.length) node.set(N("Annots"), ctx.obj(keep)); else node.delete(N("Annots"));
  }
  const cat = doc.catalog;
  if (fields || cat.lookup(N("AcroForm"))) { const af = cat.lookup(N("AcroForm")); if (af instanceof PDFDict) { cat.delete(N("AcroForm")); } }
  cat.delete(N("NeedsRendering"));
  return { flat, fields, dropped };
}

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
    const { bytes, exe, mode } = workerData;
    const doc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
    if (mode === "flatten") {
      const r = flatten(doc);
      const out = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false, objectsPerTick: 2000 });
      parentPort.postMessage({ result: out, info: r }, [out.buffer]);
      return;
    }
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
