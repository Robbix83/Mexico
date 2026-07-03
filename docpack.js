/**
 * docpack.js — Word document generation for "תיק תיעוד" portfolios
 *
 * Uses docxtemplater + pizzip + docxtemplater-image-module-free.
 * Templates live in ./templates/<type>.docx (commit-time, not user-uploaded in MVP).
 * Photos live in <UPLOADS_DIR>/<pack_id>/<filename>.
 *
 * ─── Placeholder schema (single source of truth) ────────────────────────────
 * Text fields:
 *   {site_name}             — שם האתר
 *   {site_address}          — כתובת
 *   {site_subtitle}         — שורת תיאור משנית בכותרת
 *   {contractor_org}        — גורם מבצע (חברה)
 *   {contractor_person}     — גורם מבצע (איש קשר)
 *   {pm_org}                — גורם מוביל (חברה)
 *   {pm_person}             — גורם מוביל / מנהל פרויקט (איש קשר)
 *   {customer_org}          — לקוח סופי (ארגון)
 *   {customer_person}       — לקוח סופי (איש קשר)
 *   {consultant_org}        — יועץ טכנולוגי (חברה)
 *   {consultant_person}     — יועץ טכנולוגי (איש קשר)
 *   {engineer_org}          — מהנדס טכנולוגי (חברה)
 *   {engineer_person}       — מהנדס טכנולוגי (איש קשר)
 *   {submit_date}           — תאריך הגשה
 *   {update_date}           — תאריך עדכון
 *   {intro_text}            — הקדמה (טקסט חופשי, multi-paragraph שנקטע בפסקאות)
 *   {network_arch_text}     — תיאור ארכיטקטורת רשת
 *
 * Loops:
 *   {#scope_items}{text}{/scope_items}         — תכולת הפרויקט (bullets)
 *   {#cameras}{idx},{cabinet},{name},{model},{port},{ip},{location}{/cameras}
 *   {#backhauls}{idx},{type},{mpn},{vendor},{location},{ip}{/backhauls}
 *   {#switches}{idx},{name},{mpn},{vendor},{ip}{/switches}
 *   {#photos}{%img}{caption}{/photos}          — תמונות AS-MADE
 *
 * Image tags (use `%` prefix, image module):
 *   {%network_diagram_img}   — דיאגרמת רשת (one)
 *   {%site_plan_img}         — תכנית אתר (one)
 *   inside {#photos}: {%img} — תמונה ל-loop
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const PizZip          = require('pizzip');
const Docxtemplater   = require('docxtemplater');
const ImageModule     = require('docxtemplater-image-module-free');
// pdf-to-img is ESM-only; load it lazily via dynamic import on first use
let _pdfToImg = null;
async function _getPdfToImg() {
  if (!_pdfToImg) _pdfToImg = (await import('pdf-to-img')).pdf;
  return _pdfToImg;
}
const db = require('./db');

const TEMPLATES_DIR = path.join(__dirname, 'templates');
// Pick the upload directory in this priority:
//   1. Explicit DOC_PACK_UPLOADS_DIR env var (Render dashboard or render.yaml).
//   2. /data/doc_packs if /data exists (Render's persistent disk mountPath).
//   3. <app>/data/doc_packs (local dev; on Render this is ephemeral and lost on deploy).
// Without step 2, files uploaded after a deploy land on the container's
// ephemeral disk and are wiped on the next deploy — which is exactly what
// happened to the user's site_plan / network_diagram before this change.
function _pickUploadsDir() {
  if (process.env.DOC_PACK_UPLOADS_DIR) return process.env.DOC_PACK_UPLOADS_DIR;
  try {
    if (fs.existsSync('/data') && fs.statSync('/data').isDirectory()) {
      return '/data/doc_packs';
    }
  } catch {}
  return path.join(__dirname, 'data', 'doc_packs');
}
const UPLOADS_DIR = _pickUploadsDir();
console.log('[docpack] UPLOADS_DIR =', UPLOADS_DIR);
// Datasheets live in multiple places:
//   - ds/<manufacturer>/<model>.pdf      (per-mfr layout, used by newer items)
//   - datasheets/<sku-or-model>.pdf       (flat layout — referenced from pricelists)
// We walk ALL of these so any model the user types gets matched.
const DS_PATH       = path.resolve(process.env.DS_PATH || path.join(__dirname, 'ds'));
const DS_FALLBACK   = path.join(__dirname, 'ds');         // git-committed per-mfr PDFs
const DATASHEETS_FLAT = path.join(__dirname, 'datasheets'); // git-committed flat-folder PDFs

// Ensure uploads dir exists at module load
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const VALID_PACK_TYPES = new Set(['cctv']);
function templatePath(type) {
  const safe = VALID_PACK_TYPES.has(type) ? type : 'cctv';
  return path.join(TEMPLATES_DIR, `${safe}.docx`);
}

function packDir(packId) {
  const d = path.join(UPLOADS_DIR, String(packId));
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}

function fileDiskPath(packId, filename) {
  const base = path.basename(filename);
  if (!base || base !== filename || base.includes('\0')) throw new Error('Invalid filename');
  return path.join(packDir(packId), base);
}

// ── PDF page rendering ─────────────────────────────────────────────────────
// Each datasheet PDF is rendered to PNG pages at export time so they can be
// inlined into the Word document. Rendered images are written to a temp dir
// under UPLOADS_DIR/_pdfrender so the existing image module reads them off
// disk just like uploaded photos. Caller is responsible for cleaning the dir.

const PDF_RENDER_TEMP_DIR = path.join(UPLOADS_DIR, '_pdfrender');
const PDF_RENDER_MAX_PAGES_PER_DOC   = 10;  // safety: don't blow up the docx
const PDF_RENDER_MAX_PAGES_TOTAL     = 50;  // overall cap across all datasheets
const PDF_RENDER_SCALE               = 1.5; // 1.0 = 72 DPI; 1.5 ≈ 108 DPI — good balance

async function renderPdfToPngs(pdfPath, outDir, opts = {}) {
  const maxPages = opts.maxPages || PDF_RENDER_MAX_PAGES_PER_DOC;
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const pdf = await _getPdfToImg();
  const doc = await pdf(pdfPath, { scale: PDF_RENDER_SCALE });
  const out = [];
  let i = 0;
  for await (const pngBuffer of doc) {
    i++;
    if (i > maxPages) break;
    const outPath = path.join(outDir, `${path.basename(pdfPath, '.pdf')}_${i}.png`);
    fs.writeFileSync(outPath, pngBuffer);
    out.push({ path: outPath, page: i });
  }
  return out;
}

function _cleanupRenderDir(dir) {
  try {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      try { fs.unlinkSync(path.join(dir, f)); } catch (e) { console.warn('[docpack] cleanup unlink failed:', e.message); }
    }
    fs.rmdirSync(dir);
  } catch (e) { console.warn('[docpack] cleanup dir failed:', dir, e.message); }
}

// ─── Datasheet index ───────────────────────────────────────────────────────
// On boot (and every 5 min), walk DS_PATH recursively and build a map:
//   normalizedKey  →  { absPath, mfr, original }
// The key is the filename without extension, uppercased, with spaces/dashes/
// underscores stripped — so "DS-1272ZJ-110" and "DS 1272 ZJ 110" both match.
let _dsIndex = new Map();
let _dsIndexBuiltAt = 0;

function _normalizeModel(s) {
  return String(s || '').toUpperCase().replace(/[\s_\-\.\/\\]+/g, '');
}

function _walk(dir, out) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { _walk(full, out); continue; }
    if (!ent.isFile()) continue;
    if (!/\.pdf$/i.test(ent.name)) continue;
    const stem = ent.name.replace(/\.pdf$/i, '');
    const mfr  = path.basename(path.dirname(full)); // e.g. "Hikvision"
    out.push({ key: _normalizeModel(stem), original: stem, mfr, absPath: full });
  }
}

function buildDatasheetIndex() {
  const list = [];
  for (const root of [DS_PATH, DS_FALLBACK, DATASHEETS_FLAT]) {
    if (fs.existsSync(root)) _walk(root, list);
  }
  const map = new Map();
  for (const item of list) {
    // Keep the first occurrence (DS_PATH takes priority since we walk it first)
    if (!map.has(item.key)) map.set(item.key, item);
  }
  _dsIndex = map;
  _dsIndexBuiltAt = Date.now();
  console.log(`[docpack] datasheet index built: ${map.size} entries`);
  return map.size;
}

function ensureDsIndex() {
  // Rebuild lazily if older than 5 minutes
  if (!_dsIndex.size || Date.now() - _dsIndexBuiltAt > 5 * 60 * 1000) {
    buildDatasheetIndex();
  }
}

function lookupDatasheet(modelString) {
  ensureDsIndex();
  if (!modelString) return null;
  // Exact normalized match
  const key = _normalizeModel(modelString);
  const hit = _dsIndex.get(key);
  if (hit) return hit;
  // Fallback: strip parenthetical suffixes (e.g. "(2.8mm)", "(F2.8)") before comparing.
  // The file on disk is often named after the base model without lens specs.
  const stripped = String(modelString).replace(/\s*\([^)]*\)\s*/g, '').trim();
  if (stripped && stripped !== modelString) {
    const strippedKey = _normalizeModel(stripped);
    const strippedHit = _dsIndex.get(strippedKey);
    if (strippedHit) return strippedHit;
  }
  return null;
}

// Rough manufacturer → category mapping for autocomplete scoping. When the
// user is editing the "backhauls" table, we don't want to suggest Hikvision
// camera models. Filenames in the flat datasheets/ folder are matched by
// known prefix patterns.
const _MFR_TO_CAT = {
  Hikvision: 'cameras', Uniview: 'cameras', Bosch: 'cameras', Avigilon: 'cameras',
  Axis: 'cameras', Pelco: 'cameras', Hanwha: 'cameras', Dahua: 'cameras',
  SIKLU: 'backhauls', Siklu: 'backhauls', Ubiquiti: 'backhauls', Cambium: 'backhauls', Mimosa: 'backhauls',
  Planet: 'switches', HP: 'switches', HPE: 'switches', Cisco: 'switches',
  Aruba: 'switches', Netgear: 'switches', Juniper: 'switches', Mikrotik: 'switches',
};
const _FILENAME_HINT_TO_CAT = [
  { re: /^EH[-_]?\d/i,       cat: 'backhauls' }, // SIKLU EH-600, EH-710
  { re: /^WGS[-_]?\d/i,      cat: 'switches' },  // Planet WGS-...
  { re: /^GS[-_]?\d/i,       cat: 'switches' },
  { re: /^DS[-_]?\d/i,       cat: 'cameras'  },  // Hikvision DS-...
  { re: /^IPC\d/i,           cat: 'cameras'  },  // Uniview IPC...
];
function _inferCategory(item) {
  if (_MFR_TO_CAT[item.mfr]) return _MFR_TO_CAT[item.mfr];
  for (const h of _FILENAME_HINT_TO_CAT) {
    if (h.re.test(item.original)) return h.cat;
  }
  return null; // unknown
}

// Return a URL path suitable for GET /ds/* given an index item.
function _dsRelPath(item) {
  for (const root of [DS_PATH, DS_FALLBACK]) {
    try {
      const rel = path.relative(root, item.absPath);
      if (!rel.startsWith('..')) return rel.replace(/\\/g, '/');
    } catch { /* skip */ }
  }
  // Fallback: reconstruct from mfr + original
  const prefix = (item.mfr && item.mfr !== 'datasheets') ? item.mfr + '/' : '';
  return prefix + item.original + '.pdf';
}

function searchDatasheets(query, limit = 10, categoryHint = null) {
  ensureDsIndex();
  if (!query || !query.trim()) return [];
  const q = _normalizeModel(query);
  const wantCat = categoryHint && ['cameras','backhauls','switches'].includes(categoryHint) ? categoryHint : null;
  const hits = [];
  for (const item of _dsIndex.values()) {
    if (wantCat) {
      const cat = _inferCategory(item);
      // If we know the item's category and it's the WRONG one → skip.
      // Unknown categories pass through (don't hide pdfs we can't classify).
      if (cat && cat !== wantCat) continue;
    }
    if (item.key === q) { hits.unshift({ ...item, exact: true }); }
    else if (item.key.includes(q) || q.includes(item.key)) hits.push({ ...item, exact: false });
    if (hits.length >= limit * 2) break;
  }
  return hits.slice(0, limit).map(h => ({
    model: h.original,
    mfr:   h.mfr === 'datasheets' ? '' : h.mfr, // hide noisy folder name
    exact: h.exact,
    url:   '/ds/' + _dsRelPath(h),               // ready-to-use URL for browser
  }));
}

// Index is built on first use (lazily via ensureDsIndex) and can be force-refreshed
// via POST /api/datasheets/reindex — no automatic background polling.

/**
 * imageModuleOpts() — returns options object for docxtemplater-image-module-free.
 *
 * `getImage(tagValue)` reads from disk. The tag value is the absolute file path
 *  produced by buildContext (e.g. /data/doc_packs/3/abc123.jpg).
 * `getSize(_, tagValue, tagName)` returns [widthPx, heightPx] for the image
 *  inside the document. We use 600×400 for photos and 720×400 for diagrams.
 */
const _PLACEHOLDER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQYV2NgAAIAAAUAAeImBZsAAAAASUVORK5CYII=',
  'base64'
);

function imageModuleOpts() {
  return {
    centered: false,
    getImage(tagValue) {
      try {
        if (!tagValue) return _PLACEHOLDER_PNG;
        if (typeof tagValue !== 'string') return _PLACEHOLDER_PNG;
        if (!fs.existsSync(tagValue)) return _PLACEHOLDER_PNG;
        return fs.readFileSync(tagValue);
      } catch (e) {
        console.warn('[docpack img] getImage failed:', e.message);
        return _PLACEHOLDER_PNG;
      }
    },
    getSize(_img, tagValue, tagName) {
      try {
        // PDF-rendered datasheet pages: keep the actual rendered aspect ratio.
        if (tagName === 'page_img' || /pdf_/i.test(String(tagValue || ''))) {
          if (tagValue && typeof tagValue === 'string' && fs.existsSync(tagValue)) {
            const buf = fs.readFileSync(tagValue);
            if (buf.length >= 24) {
              const w = buf.readUInt32BE(16);
              const h = buf.readUInt32BE(20);
              if (w > 0 && h > 0) {
                const targetW = 620;
                const targetH = Math.round(h * (targetW / w));
                return [targetW, targetH];
              }
            }
          }
          return [620, 800];
        }
        if (tagName && /diagram|plan/i.test(tagName)) return [530, 340];
        // Photos: 70% of A4 content width (≈11 cm) so centering is clearly visible.
        // Larger values (~560px = 14.8cm) leave only ~6mm margin each side and
        // look off-center in RTL mode even when jc=center is correctly set.
        return [430, 285];
      } catch (e) {
        console.warn('[docpack img] getSize failed:', e.message);
        return [560, 380];
      }
    },
  };
}

/**
 * buildContext(pack, files, opts) — produces the placeholder context for
 * docxtemplater. `opts.renderTempDir` is where PDF-rendered pages go (caller
 * cleans up). If `opts.renderTempDir` is omitted, datasheets are listed by
 * name only (no pages embedded) — used by dry-render at boot.
 *
 * Returns a Promise<context> because PDF rendering is async.
 */
async function buildContext(pack, files, opts = {}) {
  let data = {};
  try { data = JSON.parse(pack.data || '{}'); } catch { data = {}; }

  const scope_items = (data.scope_items || []).filter(s => s != null && String(s).trim()).map(s => ({ text: String(s) }));

  const cameras = (data.cameras || []).map((r, i) => ({
    idx:      r.idx      || (i + 1),
    cabinet:  r.cabinet  || '',
    name:     r.name     || '',
    model:    r.model    || '',
    port:     r.port     || '',
    ip:       r.ip       || '',
    location: r.location || '',
  }));

  const backhauls = (data.backhauls || []).map((r, i) => ({
    idx:      r.idx      || (i + 1),
    type:     r.type     || '',
    mpn:      r.mpn      || '',
    vendor:   r.vendor   || '',
    location: r.location || '',
    ip:       r.ip       || '',
  }));

  const switches = (data.switches || []).map((r, i) => ({
    idx:    r.idx    || (i + 1),
    name:   r.name   || '',
    mpn:    r.mpn    || '',
    vendor: r.vendor || '',
    ip:     r.ip     || '',
  }));

  // ── Images / files ──
  // Only client-visible files reach the rendered Word doc; internal artifacts
  // (price quotes, working drafts) stay in the workspace but not in the deliverable.
  const allFiles = (files || []).filter(f => (f.visibility || 'client') === 'client');

  const findFirst = (kind) => allFiles.find(f => f.kind === kind);
  const network = findFirst('network_diagram');
  const sitepl  = findFirst('site_plan');

  // Photos = explicitly 'photo' kind, OR an image-typed file that ISN'T being
  // used in a single-slot (network_diagram/site_plan). This catches files the
  // admin uploaded via the generic uploader without picking a kind, OR labeled
  // as 'general' or 'diagram' but actually a site photo.
  const _isImageFile = (f) =>
    (f.mime && /^image\//i.test(f.mime)) ||
    /\.(jpe?g|png|webp|gif|bmp|tiff?)$/i.test(f.original_name || '');
  const _usedAsSlot = new Set([network?.id, sitepl?.id].filter(Boolean));

  const photoRows = allFiles
    .filter(f => !_usedAsSlot.has(f.id) && (f.kind === 'photo' || (_isImageFile(f) && f.kind !== 'network_diagram' && f.kind !== 'site_plan')))
    .sort((a, b) => (a.sort_order - b.sort_order) || (a.id - b.id));

  // Datasheets / PDFs: render every page to PNG and embed inline in Word
  // so the client opens a single .docx and sees everything.
  const pdfFiles = allFiles.filter(f =>
    f.kind === 'datasheet' || f.kind === 'pdf' ||
    /\.pdf$/i.test(f.original_name || '')
  );
  const datasheets = [];
  let totalPagesRendered = 0;
  if (opts.renderTempDir && pdfFiles.length) {
    for (const f of pdfFiles) {
      if (totalPagesRendered >= PDF_RENDER_MAX_PAGES_TOTAL) break;

      // Resolve the file path. Linked datasheets (filename=null) have an
      // external_path that may have been stored on a different machine/OS
      // (e.g. a Windows dev machine storing C:\Mexico\ds\... paths that
      // don't exist on the Linux Render server).  When the stored path is
      // missing, re-lookup the datasheet by name in the current index so
      // the same PDF can be found at its current runtime location.
      let src = f.filename ? fileDiskPath(f.pack_id, f.filename) : (f.external_path || '');
      if (!src || !fs.existsSync(src)) {
        if (!f.filename) {
          // Try re-resolving via the live datasheet index using the file's
          // original_name (e.g. "DS-2DF8242IX-AEL.pdf") as the model key.
          const modelHint = (f.original_name || path.basename(f.external_path || ''))
            .replace(/\.pdf$/i, '');
          const ds = modelHint ? lookupDatasheet(modelHint) : null;
          if (ds && fs.existsSync(ds.absPath)) {
            src = ds.absPath;
            // Update the stored path so future exports find it immediately
            try { db.updateDocPackFileExternalPath(f.id, ds.absPath); } catch (e) { console.warn('[docpack] path update failed:', e.message); }
          }
        }
      }
      const dsName = f.original_name || (f.external_path ? path.basename(f.external_path) : f.filename) || '';
      if (!src || !fs.existsSync(src)) {
        console.warn('[docpack] datasheet not found, skipping:', dsName, '| path:', src || '(none)');
        continue;
      }
      let pages = [];
      try {
        const remaining = PDF_RENDER_MAX_PAGES_TOTAL - totalPagesRendered;
        const maxPages = Math.min(PDF_RENDER_MAX_PAGES_PER_DOC, remaining);
        console.log('[docpack] rendering PDF:', dsName, '| path:', src);
        pages = await renderPdfToPngs(src, opts.renderTempDir, { maxPages });
        totalPagesRendered += pages.length;
        console.log('[docpack] rendered', pages.length, 'pages for', dsName);
      } catch (e) {
        console.error('[docpack] PDF render FAILED for', dsName, ':', e.message);
      }
      datasheets.push({
        name: dsName,
        mfr:  f.caption || '',
        pages: pages.map(p => ({ page_img: p.path, page_num: p.page })),
      });
    }
  } else if (pdfFiles.length) {
    // Dry-render / no-render path: just list names, no page images
    for (const f of pdfFiles) {
      datasheets.push({
        name: f.original_name || (f.external_path ? path.basename(f.external_path) : f.filename),
        mfr:  f.caption || '',
        pages: [],
      });
    }
  }

  return {
    site_name:        data.site_name        || pack.name || '',
    site_address:     data.site_address     || '',
    site_subtitle:    data.site_subtitle    || '',
    contractor_org:   data.contractor_org   || '',
    contractor_person:data.contractor_person|| '',
    pm_org:           data.pm_org           || '',
    pm_person:        data.pm_person        || '',
    customer_org:     data.customer_org     || '',
    customer_person:  data.customer_person  || '',
    consultant_org:   data.consultant_org   || '',
    consultant_person:data.consultant_person|| '',
    engineer_org:     data.engineer_org     || '',
    engineer_person:  data.engineer_person  || '',
    submit_date:      data.submit_date ? (() => { try { const d=new Date(data.submit_date); return isNaN(d)?data.submit_date:d.toLocaleDateString('he-IL'); } catch{return data.submit_date;} })() : '',
    update_date:      data.update_date ? (() => { try { const d=new Date(data.update_date); return isNaN(d)?data.update_date:d.toLocaleDateString('he-IL'); } catch{return data.update_date;} })() : '',
    intro_text:       data.intro_text       || '',
    network_arch_text:data.network_arch_text|| '',
    scope_items,
    cameras,
    backhauls,
    switches,
    // Image tag values are absolute paths; getImage() reads them
    network_diagram_img: network ? _imgSourcePath(network) : '',
    site_plan_img:       sitepl  ? _imgSourcePath(sitepl)  : '',
    photos: photoRows.map(p => ({
      img:     _imgSourcePath(p),
      caption: p.caption || '',
    })),
    datasheets,
    // Useful flags for conditional sections inside the template
    has_cameras:   cameras.length     > 0,
    has_backhauls: backhauls.length   > 0,
    has_switches:  switches.length    > 0,
    has_photos:    photoRows.length   > 0,
    has_network_diagram: !!network,
    has_site_plan:       !!sitepl,
    has_datasheets: datasheets.length > 0,
  };
}

// Image source: prefer uploaded file (under UPLOADS_DIR); fall back to external_path
// (used for datasheets auto-linked from /data/ds/...). Tries multiple historical
// upload locations so files saved before DOC_PACK_UPLOADS_DIR env var was set
// can still be embedded.
function _imgSourcePath(file) {
  if (file.external_path && fs.existsSync(file.external_path)) return file.external_path;
  if (!file.filename) return '';
  const candidates = [
    fileDiskPath(file.pack_id, file.filename),
    path.join('/data/doc_packs', String(file.pack_id), file.filename),
    path.join(__dirname, 'data', 'doc_packs', String(file.pack_id), file.filename),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return '';
}

/**
 * generateDocPack(packId) — produces a single .docx file with all client-
 * visible PDFs (datasheets) rendered as inline images in an appendix section.
 * Returns a Promise<Buffer> containing the .docx bytes.
 */
async function generateDocPack(packId) {
  const pack = db.getDocPack(packId);
  if (!pack) {
    const e = new Error('Pack not found'); e.code = 'PACK_NOT_FOUND';
    throw e;
  }
  const tplPath = templatePath(pack.type);
  if (!fs.existsSync(tplPath)) {
    const e = new Error(`Template missing: ${path.basename(tplPath)}`); e.code = 'TEMPLATE_MISSING';
    throw e;
  }
  const files = db.listDocPackFiles(packId);

  // Per-export temp dir for PDF-rendered PNGs; cleaned up after render
  const renderTempDir = path.join(PDF_RENDER_TEMP_DIR, crypto.randomBytes(8).toString('hex'));

  try {
    const context = await buildContext(pack, files, { renderTempDir });
    const content = fs.readFileSync(tplPath, 'binary');
    const zip = new PizZip(content);
    const doc = new Docxtemplater(zip, {
      paragraphLoop: true,
      linebreaks: true,
      modules: [new ImageModule(imageModuleOpts())],
      errorLogging: 'json',
    });
    doc.render(context);
    return _forceRtl(doc.getZip()).generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  } finally {
    _cleanupRenderDir(renderTempDir);
  }
}

/**
 * Post-process the generated OOXML zip to force full RTL/Hebrew mode.
 *
 * Mirrors the 4-layer approach that is confirmed working in a reference
 * Node.js/docx project:
 *
 *   Layer 1 — paragraph level : <w:bidi/> in every <w:pPr>
 *   Layer 2 — section level   : <w:bidi/> in every <w:sectPr>
 *   Layer 3 — run level       : <w:rtl/> + <w:lang he-IL> in every <w:rPr>
 *                                ← THIS IS THE KEY MISSING PIECE:
 *                                  without it Word's BIDI algorithm may flip
 *                                  individual runs even in a bidi paragraph.
 *   Layer 4 — document level  : <w:bidi/> in word/settings.xml
 *                                ← Without this Word ignores layers 1-3 entirely.
 *
 * Applied to word/document.xml and word/styles.xml (so both filled
 * content and style-defined text are covered).
 */
function _forceRtl(zip) {
  ['word/document.xml', 'word/styles.xml'].forEach(name => {
    if (!zip.files[name]) return;
    let xml = zip.files[name].asText();

    // ── Layer 1: paragraph alignment ──
    // The template already has <w:bidi w:val="1"/> in the CORRECT schema position
    // within each <w:pPr> (python-docx places it at position ~17 per OOXML spec,
    // after pStyle and before jc).  DO NOT inject another <w:bidi/> — that would
    // put it at position 1, violating schema order and causing Word to ignore it
    // (same root cause as the rPr fix earlier).
    //
    // What we DO fix:
    // - self-closing <w:pPr/> elements (rare, from empty template paragraphs)
    // - convert jc=right → jc=start (direction-relative alignment)
    // Handle rare self-closing <w:pPr/> with minimal correct content
    xml = xml.replace(/<w:pPr\/>/g,
      '<w:pPr><w:bidi w:val="1"/><w:jc w:val="start"/></w:pPr>');
    // Safety: convert any remaining explicit right-alignment to direction-aware "start"
    xml = xml.replace(/<w:jc w:val="right"\/>/g, '<w:jc w:val="start"/>');

    // ── Layer 2: section RTL ──
    xml = xml.replace(/<\/w:sectPr>/g, '<w:bidi/></w:sectPr>');

    // ── Layer 3: run RTL — CRITICAL schema-order fix ──
    //
    // OOXML spec §17.3.2.27: <w:rPr> child elements MUST appear in a specific
    // order ending with: ... sz/szCs → highlight → rtl → cs → lang → ...
    // Injecting <w:rtl/> at the START of <w:rPr> (after the opening tag) puts
    // it BEFORE <w:sz>, <w:rFonts>, etc. — Word silently ignores mispositioned
    // elements in strict-mode Office builds.
    //
    // Fix: strip existing rtl/lang tags, then inject them BEFORE </w:rPr>
    // so they land at the END of the element — correct per spec and confirmed
    // working in the reference project that uses the `docx` npm library.
    //
    xml = xml.replace(/<w:rtl\/>\s*/g, '');           // remove old (wrong-position) rtl
    xml = xml.replace(/<w:lang[^\/]*\/>\s*/g, '');    // remove old lang tags
    xml = xml.replace(/<w:rPr\/>/g, '<w:rPr><w:rtl/><w:lang w:val="he-IL" w:bidi="he-IL"/></w:rPr>');
    // Inject before each CLOSING </w:rPr> → correct end-of-element position
    xml = xml.replace(/<\/w:rPr>/g,
      '<w:rtl/><w:lang w:val="he-IL" w:bidi="he-IL"/></w:rPr>');

    zip.file(name, xml);
  });

  // ── Layer 4: document-level direction — nuclear replace ──
  // Replace settings.xml ENTIRELY with a minimal RTL-clean version.
  //
  // Reason: python-docx's default template includes <w:compat> with
  // <w:doNotFlipMirrorIndents w:val="1"/> which prevents Word from fully
  // activating RTL layout even when <w:bidi/> is present.  The working
  // reference project (docx npm library) generates a clean settings.xml
  // without any compat block and it works correctly.
  //
  // We keep only: <w:bidi/>, tab stop, spacing control, and Hebrew lang.
  const settingsName = 'word/settings.xml';
  if (zip.files[settingsName]) {
    const cleanSettings =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:settings` +
      ` xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"` +
      ` xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"` +
      ` xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"` +
      ` mc:Ignorable="w14">` +
      `<w:bidi/>` +
      `<w:defaultTabStop w:val="720"/>` +
      `<w:characterSpacingControl w:val="doNotCompress"/>` +
      `<w:themeFontLang w:val="he-IL" w:eastAsia="he-IL" w:bidi="he-IL"/>` +
      `</w:settings>`;
    zip.file(settingsName, cleanSettings);
  }

  return zip;
}

/**
 * dryRenderAllTemplates() — boot-time sanity check; renders every template
 * in TEMPLATES_DIR with empty sample data so we catch malformed templates
 * before the first user request. Logs results; does not throw.
 */
async function dryRenderAllTemplates() {
  if (!fs.existsSync(TEMPLATES_DIR)) {
    console.log('[docpack] templates/ dir not found — skipping dry-render');
    return;
  }
  const files = fs.readdirSync(TEMPLATES_DIR).filter(f => f.toLowerCase().endsWith('.docx'));
  if (!files.length) {
    console.log('[docpack] no templates found in templates/ — skipping dry-render');
    return;
  }
  const samplePack = { id: 0, name: 'דוגמה', type: 'cctv', data: '{}' };
  for (const f of files) {
    try {
      const content = fs.readFileSync(path.join(TEMPLATES_DIR, f), 'binary');
      const zip = new PizZip(content);
      const doc = new Docxtemplater(zip, {
        paragraphLoop: true,
        linebreaks: true,
        modules: [new ImageModule(imageModuleOpts())],
      });
      // No renderTempDir → datasheets list only, no PDFs rendered
      const ctx = await buildContext(samplePack, []);
      doc.render(ctx);
      console.log(`[docpack] ✓ template ${f} dry-renders OK`);
    } catch (e) {
      console.error(`[docpack] ✗ template ${f} FAILED dry-render:`, e.message);
      if (e.properties && e.properties.errors) {
        for (const err of e.properties.errors.slice(0, 5)) {
          console.error('  -', err.message);
        }
      }
    }
  }
}

/**
 * sweepAndAttachDatasheets(packId, contributor) — pre-export hook that walks
 * the pack's equipment tables (cameras/backhauls/switches) and, for any model
 * we recognize but haven't attached yet, inserts a datasheet doc_pack_files
 * row pointing at the on-disk PDF.
 *
 * Idempotent: safe to call multiple times. Returns the count of newly
 * attached datasheets.
 */
function sweepAndAttachDatasheets(packId, contributor) {
  const pack = db.getDocPack(packId);
  if (!pack) return 0;
  let data = {};
  try { data = JSON.parse(pack.data || '{}'); } catch { return 0; }

  // Collect unique model strings across all equipment tables
  const models = new Set();
  for (const tbl of ['cameras', 'backhauls', 'switches']) {
    const rows = Array.isArray(data[tbl]) ? data[tbl] : [];
    for (const r of rows) {
      const m = (r.model || r.mpn || '').trim();
      if (m) models.add(m);
    }
  }
  if (!models.size) return 0;

  const existingPaths = new Set(
    db.listDocPackFiles(packId)
      .filter(f => f.external_path)
      .map(f => f.external_path)
  );

  let attached = 0;
  for (const model of models) {
    const ds = lookupDatasheet(model);
    if (!ds) continue;
    if (existingPaths.has(ds.absPath)) continue;
    db.addDocPackFile({
      packId,
      kind: 'datasheet',
      filename: null,
      originalName: ds.original + '.pdf',
      mime: 'application/pdf',
      size: (() => { try { return fs.statSync(ds.absPath).size; } catch { return 0; } })(),
      caption: ds.mfr,
      note: `דף מוצר עבור ${model}`,
      visibility: 'client',
      contributor: contributor || '(export-sweep)',
      sortOrder: Date.now() % 1_000_000,
      externalPath: ds.absPath,
    });
    existingPaths.add(ds.absPath);
    attached++;
  }
  return attached;
}

module.exports = {
  buildContext,
  generateDocPack,
  dryRenderAllTemplates,
  fileDiskPath,
  packDir,
  buildDatasheetIndex,
  lookupDatasheet,
  searchDatasheets,
  sweepAndAttachDatasheets,
  UPLOADS_DIR,
  TEMPLATES_DIR,
  DS_PATH,
};
