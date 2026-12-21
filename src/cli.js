#!/usr/bin/env node
// node:sqlite works without flags but prints an "experimental" notice on every
// run in Node 22 and 24. Hide that one notice, then load the real CLI. The
// import has to be dynamic: static ones load node:sqlite before this code runs.
const emit = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String(warning?.message ?? warning).startsWith('SQLite is an experimental feature')) return;
  emit.call(process, warning, ...rest);
};

await import('./main.js');
