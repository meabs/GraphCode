import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importsPackage, parseImport, refMatches } from '../src/links.js';

const bind = (lang, module, statement) => parseImport(lang, module, statement);

test('packages match whole path segments only', () => {
  const pkgs = [{ lang: 'js', name: '@acme/lib' }];
  assert.ok(importsPackage('js', '@acme/lib', pkgs));
  assert.ok(importsPackage('js', '@acme/lib/util', pkgs));
  assert.ok(!importsPackage('js', '@acme/library', pkgs));
  assert.ok(!importsPackage('python', '@acme/lib', pkgs));
});

test('js: aliases, namespaces and defaults', () => {
  const named = bind('js', '@acme/lib', "import { charge as pay, type Money } from '@acme/lib';");
  assert.ok(refMatches('pay', 'calls', 'charge', named));
  assert.ok(!refMatches('pay', 'calls', 'pay', named));
  assert.ok(!refMatches('charge', 'calls', 'charge', named));
  assert.ok(refMatches('Money', 'references', 'Money', named));
  const ns = bind('js', '@acme/lib', "import * as lib from '@acme/lib';");
  assert.ok(refMatches('lib.round', 'calls', 'round', ns));
  assert.ok(!refMatches('other.round', 'calls', 'round', ns));
  assert.ok(!refMatches('round', 'calls', 'round', ns));
  assert.ok(refMatches('Thing', 'instantiates', 'Thing', ns));
  const def = bind('js', '@acme/lib', "import lib, { x } from '@acme/lib';");
  assert.ok(refMatches('lib.go', 'calls', 'go', def));
});

test('python: import, import as, from import', () => {
  assert.ok(refMatches('bb.go', 'calls', 'go', bind('python', 'billing', 'import billing as bb')));
  assert.ok(refMatches('billing.pay.x', 'calls', 'x', bind('python', 'billing.pay', 'import billing.pay')));
  const from = bind('python', 'billing.pay', 'from billing.pay import (\n  charge as c,\n  refund,\n)');
  assert.ok(refMatches('c', 'calls', 'charge', from));
  assert.ok(refMatches('refund', 'calls', 'refund', from));
});

test('go: package name, alias and version suffix', () => {
  assert.ok(refMatches('b.Charge', 'calls', 'Charge', bind('go', 'acme.com/billing/pay', 'b "acme.com/billing/pay"')));
  assert.ok(refMatches('tax.Rate', 'calls', 'Rate', bind('go', 'acme.com/tax', '"acme.com/tax"')));
  assert.ok(refMatches('tax.Rate', 'calls', 'Rate', bind('go', 'acme.com/tax/v2', '"acme.com/tax/v2"')));
});

test('rust: use trees and full paths', () => {
  const b = bind('rust', 'billing', 'use billing::pay::{charge, refund as r};');
  assert.ok(refMatches('charge', 'calls', 'charge', b));
  assert.ok(refMatches('r', 'calls', 'refund', b));
  assert.ok(refMatches('billing::tax::rate', 'calls', 'rate', b));
  assert.ok(!refMatches('pay', 'calls', 'pay', b));
});
