// Fastest Nested JSON Flattener to Dotted CSV
// Reads the single <id>.in file from /input, writes /output/<id>.out.
// INPUT_DIR / OUTPUT_DIR env vars may override the directories (for testing).
'use strict';
const fs = require('fs');

const inDir = process.env.INPUT_DIR || '/input';
const outDir = process.env.OUTPUT_DIR || '/output';

// --- locate input file -------------------------------------------------------
const entries = fs.readdirSync(inDir);
let inName = null;
for (let i = 0; i < entries.length; i++) {
  if (entries[i].endsWith('.in')) { inName = entries[i]; break; }
}
if (inName === null) inName = entries[0];
const outName = inName.endsWith('.in')
  ? inName.slice(0, -3) + '.out'
  : inName + '.out';

const rows = JSON.parse(fs.readFileSync(inDir + '/' + inName, 'utf8'));

// --- CSV quoting -------------------------------------------------------------
// Quote exactly when the field contains , " LF or CR; double inner quotes.
function quoteField(s) {
  if (s.indexOf('"') >= 0) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  if (s.indexOf(',') >= 0 || s.indexOf('\n') >= 0 || s.indexOf('\r') >= 0) {
    return '"' + s + '"';
  }
  return s;
}

// --- flatten -----------------------------------------------------------------
// Column names get a provisional index in first-seen order; after sorting we
// build a provisional -> final permutation, so row assembly never re-hashes
// a column name. Leaf cells are stored CSV-ready in flat parallel arrays.
const colIndex = Object.create(null); // name -> provisional index
const colNames = [];                  // provisional index -> name
const leafCol = [];                   // provisional column index per leaf
const leafCell = [];                  // CSV-ready cell text per leaf
const rowStart = new Array(rows.length + 1);

function walk(obj, prefix) {
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const name = prefix === '' ? k : prefix + '.' + k;
    const v = obj[k];
    if (v === null) {
      addLeaf(name, '');
      continue;
    }
    const t = typeof v;
    if (t === 'string') {
      addLeaf(name, quoteField(v));
    } else if (t === 'number') {
      // JSON.stringify form: finite numbers match String(v); +-Infinity
      // (e.g. 1e999) stringifies to "null".
      addLeaf(name, v === Infinity || v === -Infinity ? 'null' : '' + v);
    } else if (t === 'boolean') {
      addLeaf(name, v ? 'true' : 'false');
    } else if (Array.isArray(v)) {
      addLeaf(name, quoteField(JSON.stringify(v)));
    } else {
      walk(v, name); // nested plain object; {} simply adds nothing
    }
  }
}

function addLeaf(name, cell) {
  let idx = colIndex[name];
  if (idx === undefined) {
    idx = colNames.length;
    colIndex[name] = idx;
    colNames.push(name);
  }
  leafCol.push(idx);
  leafCell.push(cell);
}

for (let r = 0; r < rows.length; r++) {
  rowStart[r] = leafCol.length;
  const row = rows[r];
  if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
    walk(row, '');
  }
}
rowStart[rows.length] = leafCol.length;

// --- sort columns (JS default sort: UTF-16 code units) -----------------------
const sortedNames = colNames.slice().sort();
const ncols = sortedNames.length;
const perm = new Array(ncols); // provisional -> final
for (let i = 0; i < ncols; i++) perm[colIndex[sortedNames[i]]] = i;

// --- write output in pieces --------------------------------------------------
let fd;
try {
  fd = fs.openSync(outDir + '/' + outName, 'w');
} catch (e) {
  fs.mkdirSync(outDir, { recursive: true });
  fd = fs.openSync(outDir + '/' + outName, 'w');
}
let parts = [];
function flush() {
  if (parts.length !== 0) {
    fs.writeSync(fd, parts.join(''));
    parts = [];
  }
}

// Header (empty line when there are no columns; [] input -> just "\n").
if (ncols === 0) {
  parts.push('\n');
} else {
  const header = new Array(ncols);
  for (let i = 0; i < ncols; i++) header[i] = quoteField(sortedNames[i]);
  parts.push(header.join(','), '\n');
}

const totalLeaves = leafCol.length;
const sparse = ncols > 16 && totalLeaves * 4 < rows.length * ncols;

if (sparse) {
  // Sparse wide table: most cells are empty, so emit comma runs between the
  // few filled cells instead of joining a mostly-empty array per row.
  // Cache comma-run strings when the column count is modest.
  let runs = null;
  if (ncols <= 2048) {
    runs = new Array(ncols + 1);
    runs[0] = '';
    for (let i = 1; i <= ncols; i++) runs[i] = runs[i - 1] + ',';
  }
  const commaRun = runs
    ? (n) => runs[n]
    : (n) => ','.repeat(n);

  for (let r = 0; r < rows.length; r++) {
    const start = rowStart[r];
    const m = rowStart[r + 1] - start;
    if (m === 0) {
      parts.push(commaRun(ncols - 1), '\n');
    } else {
      // Copy this row's leaves with final column indexes, insertion-sort
      // by column (m is small in sparse tables).
      const fi = new Array(m);
      const cv = new Array(m);
      for (let i = 0; i < m; i++) {
        fi[i] = perm[leafCol[start + i]];
        cv[i] = leafCell[start + i];
      }
      for (let i = 1; i < m; i++) {
        const f = fi[i];
        const c = cv[i];
        let j = i - 1;
        while (j >= 0 && fi[j] > f) {
          fi[j + 1] = fi[j];
          cv[j + 1] = cv[j];
          j--;
        }
        fi[j + 1] = f;
        cv[j + 1] = c;
      }
      parts.push(commaRun(fi[0]), cv[0]);
      for (let i = 1; i < m; i++) {
        parts.push(commaRun(fi[i] - fi[i - 1]), cv[i]);
      }
      parts.push(commaRun(ncols - 1 - fi[m - 1]), '\n');
    }
    if (parts.length > 16384) flush();
  }
} else {
  // Dense table: fill a reusable row array and join it.
  const rowArr = new Array(ncols).fill('');
  for (let r = 0; r < rows.length; r++) {
    const start = rowStart[r];
    const end = rowStart[r + 1];
    for (let i = start; i < end; i++) {
      rowArr[perm[leafCol[i]]] = leafCell[i];
    }
    parts.push(rowArr.join(','), '\n');
    for (let i = start; i < end; i++) {
      rowArr[perm[leafCol[i]]] = '';
    }
    if (parts.length > 8192) flush();
  }
}

flush();
fs.closeSync(fd);
