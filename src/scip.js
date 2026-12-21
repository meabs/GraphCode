// Reads SCIP indexes: the output of compiler-based indexers such as scip-python,
// scip-typescript and scip-go. SCIP is a protobuf format, and we need only a few
// of its fields, so this decodes them directly instead of pulling in a protobuf
// library. Schema: https://github.com/scip-code/scip/blob/main/scip.proto

function varint(buf, at) {
  let value = 0;
  let scale = 1;
  let pos = at;
  for (;;) {
    if (pos >= buf.length) throw new Error('truncated');
    const byte = buf[pos++];
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return [value, pos];
    scale *= 128;
    if (pos - at > 10) throw new Error('bad varint');
  }
}

/** Yield [field number, value]; value is a number or a Buffer slice. */
function* fields(buf) {
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = varint(buf, pos);
    const type = tag % 8;
    const field = Math.floor(tag / 8);
    if (field === 0) throw new Error('bad field');
    if (type === 0) {
      let value;
      [value, pos] = varint(buf, pos);
      yield [field, value];
    } else if (type === 2) {
      let length;
      [length, pos] = varint(buf, pos);
      if (pos + length > buf.length) throw new Error('truncated');
      yield [field, buf.subarray(pos, pos + length)];
      pos += length;
    } else if (type === 1 || type === 5) {
      pos += type === 1 ? 8 : 4;
      if (pos > buf.length) throw new Error('truncated');
    } else {
      throw new Error(`bad wire type ${type}`);
    }
  }
}

function packed(value, into) {
  if (typeof value === 'number') { into.push(value); return; }
  for (let pos = 0; pos < value.length;) {
    let n;
    [n, pos] = varint(value, pos);
    into.push(n);
  }
}

/** The typed ranges newer indexers write: consecutive fields, zeros left out. */
function typedRange(buf, size) {
  const out = new Array(size).fill(0);
  for (const [f, v] of fields(buf)) if (f <= size) out[f - 1] = v;
  return out;
}

const DEFINITION = 1;

function occurrence(buf) {
  let range = [];
  let symbol = '';
  let roles = 0;
  for (const [f, v] of fields(buf)) {
    if (f === 1) packed(v, range);
    else if (f === 2) symbol = v.toString('utf8');
    else if (f === 3) roles = v;
    else if (f === 8) range = typedRange(v, 3);
    else if (f === 9) range = typedRange(v, 4);
  }
  // [line, start, end] on one line, or [line, start, endLine, end]. No symbol
  // name spans lines, so occurrences that do are of no use here.
  if (range.length === 4 && range[0] === range[2]) range = [range[0], range[1], range[3]];
  return range.length === 3 ? { line: range[0], start: range[1], end: range[2], symbol, definition: (roles & DEFINITION) !== 0 } : null;
}

function document(buf) {
  const doc = { path: '', encoding: 0, occurrences: [] };
  for (const [f, v] of fields(buf)) {
    if (f === 1) doc.path = v.toString('utf8');
    else if (f === 6) doc.encoding = v;
    else if (f === 2) {
      const o = occurrence(v);
      if (o && o.symbol && !o.symbol.startsWith('local ')) doc.occurrences.push(o);
    }
  }
  return doc;
}

/**
 * Yield the documents of a SCIP index one at a time, to keep memory down.
 * Each carries the project root the indexer ran in, as a file:// URL.
 */
export function* readScip(buf) {
  let seen = false;
  let root = '';
  try {
    for (const [f, v] of fields(buf)) {
      if (f === 1) {
        seen = true;
        for (const [g, w] of fields(v)) if (g === 3) root = w.toString('utf8');
      }
      if (f === 2) { seen = true; yield { ...document(v), root }; }
    }
  } catch (e) {
    throw new Error(`Not a valid SCIP index (${e.message})`);
  }
  if (!seen) throw new Error('Not a valid SCIP index (no metadata)');
}

/**
 * Split a SCIP symbol into its package and descriptors, for example
 *   scip-python python click 8.1.8 `click.utils`/echo().
 * gives { pkg: 'click', path: [{ name: 'click.utils', kind: 'namespace' }, { name: 'echo', kind: 'method' }] }.
 * Returns null for locals and anything malformed.
 */
export function parseSymbol(symbol) {
  let pos = 0;
  // Scheme, manager, package name and version end at a space; "  " is a literal space.
  const word = () => {
    let out = '';
    while (pos < symbol.length) {
      if (symbol[pos] === ' ') {
        if (symbol[pos + 1] !== ' ') { pos++; return out; }
        pos++;
      }
      out += symbol[pos++];
    }
    return null;
  };
  const scheme = word();
  const manager = word();
  const pkg = word();
  const version = word();
  if (version === null || scheme === 'local') return null;

  const name = () => {
    let out = '';
    if (symbol[pos] === '`') {
      pos++;
      while (pos < symbol.length) {
        if (symbol[pos] === '`') {
          if (symbol[pos + 1] !== '`') { pos++; return out; }
          pos++;
        }
        out += symbol[pos++];
      }
      return null;
    }
    while (pos < symbol.length && /[\p{L}\p{N}_+\-$]/u.test(symbol[pos])) out += symbol[pos++];
    return out;
  };
  const path = [];
  while (pos < symbol.length) {
    const open = symbol[pos];
    if (open === '[' || open === '(') {
      pos++;
      const n = name();
      if (n === null || symbol[pos] !== (open === '[' ? ']' : ')')) return null;
      pos++;
      path.push({ name: n, kind: open === '[' ? 'type-parameter' : 'parameter' });
      continue;
    }
    const n = name();
    if (!n) return null;
    const suffix = symbol[pos++];
    if (suffix === '(') {
      const end = symbol.indexOf(').', pos);
      if (end < 0) return null;
      pos = end + 2;
      path.push({ name: n, kind: 'method' });
    } else {
      const kind = { '/': 'namespace', '#': 'type', '.': 'term', ':': 'meta', '!': 'macro' }[suffix];
      if (!kind) return null;
      path.push({ name: n, kind });
    }
  }
  return { scheme, manager, pkg: pkg === '.' ? '' : pkg, path };
}
