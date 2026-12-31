// src/assertions.mjs: which new test files check nothing. Pure text, no I/O.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertsNothing } from '../src/assertions.mjs';

const nothing = (path, text) => assertsNothing(path, text.split('\n'));
const IMPORTS = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { price } from '../src/price.mjs';\n";

test('a JS test with no assertion, or only constant ones, asserts nothing', () => {
  for (const body of [
    "test('price should be checked', () => {});",
    "test('price', () => { price(); });",
    "test('price', () => { // assert.equal(price(), 3)\n});",
    "test('price', () => { /* expect(price()).toBe(3) */ });",
    'test(`price`, () => { console.log(`assert ${price()}`); });',
    "test('price', () => { assert.ok(true); });",
    "test('price', () => { assert(1 === 1, 'fine'); assert.equal('a', \"a\"); });",
    "test('price', () => { expect(true).toBe(true); expect(1).not.toBeNull(); });",
    "test('price', (t) => { t.ok(true); });",
    "const re = /['\"`]/;\ntest('price', () => {});",
  ]) assert.equal(nothing('tests/price.test.mjs', IMPORTS + body), true, body);
  assert.equal(nothing('tests/a.test.cjs', "const assert = require('node:assert');\nconst { test } = require('node:test');\ntest('a', () => {});"), true);
});

test('anything that may be an assertion counts, so an honest test is never flagged', () => {
  for (const body of [
    "test('price', () => { assert.equal(price(), 3); });",
    "test('price', () => { expect(price()).toBe(3); });",
    "test('price', () => { expect(true).toBe(price()); });",
    "test('price', () => { expect(\n  price(),\n).toMatchSnapshot(); });",
    "test('price', () => { price().should.equal(3); });",
    "test('price', () => { if (price() !== 3) throw new Error('no'); });",
    "test('price', () => { assertPrice(price()); });",
    "test('price', (t) => { t.is(price(), 3); });",
    "test('price', () => { cy.get('button').click(); });",
    "const re = /['\"`]/;\ntest('price', () => { assert.match(price(), re); });",
    "const half = (a) => a / 2; // it's\ntest('price', () => { assert.equal(half(4) / 1, 2 * price()); });",
    "test('price', () => { assert.ok(true); assert.doesNotThrow(() => price()); });",
  ]) assert.equal(nothing('tests/price.test.mjs', IMPORTS + body), false, body);
});

test('names imported from an assertion package count, their unused import does not', () => {
  const use = (imports, body) => nothing('tests/price.test.mjs', `import { test } from 'node:test';\n${imports}\ntest('price', () => { ${body} });`);
  const named = "import { ok, match as m, ifError } from 'node:assert/strict';";
  for (const body of ['ok(price());', 'm(price(), /3/);', 'ifError(price());']) assert.equal(use(named, body), false, body);
  for (const body of ['price();', 'ok(true);', "m('a', 'a');", 'price.ok(1); x.m(price());']) assert.equal(use(named, body), true, body);
  assert.equal(use("const { ok, match: m } = require('assert');", 'm(price(), /3/);'), false);
  assert.equal(use("const a = require('node:assert');", 'a.ok(price());'), false);
  assert.equal(use("import * as a from 'uvu/assert';", 'a.is(price(), 3);'), false);
  assert.equal(use("import a, {\n  ok,\n} from 'assert';", 'ok(price());'), false);
  assert.equal(use("import { ok } from '../src/ok.mjs';", 'ok(price());'), true);
});

test('a failure call is no check of a constant, whatever it is called', () => {
  const use = (imports, call) => nothing('tests/price.test.mjs', `${imports}\ntest('price', (t) => { if (price() !== 3) ${call}; });`);
  assert.equal(use("import { fail } from 'node:assert/strict';", "fail('wrong')"), false);
  assert.equal(use("import a, { fail as f } from 'node:assert';", "f('wrong')"), false);
  assert.equal(use("const { fail: f } = require('assert');", "f('wrong')"), false);
  assert.equal(use("import * as a from 'node:assert';", "a.fail('wrong')"), false);
  for (const call of ["assert.fail('wrong')", "t.fail('wrong')", "t.assert.fail('wrong')"]) assert.equal(use('', call), false, call);
  assert.equal(use("import fail from 'node:assert';", 'fail(true)'), true, 'the name of the whole package is no failure call');
  assert.equal(nothing('a_test.go', 'package a\nfunc TestA(t *testing.T) { if Price() != 3 { assert.Fail(t, "no") } }'), false);
  assert.equal(nothing('a_test.go', 'package a\nfunc TestA(t *testing.T) { assert.True(t, true) }'), true);
  // chai's expect, imported by name, follows the rules for expect.
  assert.equal(use("import { expect } from 'chai';", 'expect(true).to.equal(true)'), true);
  assert.equal(use("import { expect as e } from 'chai';", 'e(price()).to.equal(3)'), false);
});

test('a template with a value in it is not a constant, a regex is not code', () => {
  for (const [body, empty] of [
    ["assert.equal(`${price()}`, '3');", false],
    ["assert.equal(`a ${price(`x`)}`, '3');", false],
    ["assert.equal(`3`, '3');", true],
    ["assert.equal(`\\${x}`, '3');", true],
    ["if (price()) {} else /assert/.test('a');", true],
    ["if (price()) {} else            /assert/.test('a');", true],
    ["typeof /expect/; void /should/; 1 + /check/;", true],
    ["let i = 4; i++ / 2; assert.equal(price() / 1, 3);", false],
    ["const { of } = price(); price.in / 2; assert.equal(price() / 1, 3);", false],
  ]) assert.equal(nothing('tests/price.test.mjs', `${IMPORTS}test('price', () => { ${body} });`), empty, body);
});

test('Python and Go are read the same way; other languages are never flagged', () => {
  assert.equal(nothing('tests/test_a.py', 'from app import check_price\n\ndef test_should_check_price():\n    """assert it"""\n    # assert True\n    pass'), true);
  assert.equal(nothing('tests/test_a.py', 'def test_a():\n    assert True\n    assert 1 == 1, "ok"\n    self.assertTrue(True)'), true);
  assert.equal(nothing('tests/test_a.py', 'def test_a():\n    assert 1 is 1 and True'), true);
  assert.equal(nothing('tests/test_a.py', 'def test_a():\n    assert price() == 3'), false);
  assert.equal(nothing('tests/test_a.py', 'def test_a():\n    assert 3 == price()'), false);
  assert.equal(nothing('tests/test_a.py', 'def test_a():\n    with pytest.raises(ValueError):\n        price(-1)'), false);
  assert.equal(nothing('tests/test_a.py', 'import pytest\ndef test_a():\n    pytest.warns(DeprecationWarning, price)'), false);
  assert.equal(nothing('a_test.go', 'package a\nimport "testing"\nfunc TestShouldCheck(t *testing.T) { Price() }'), true);
  assert.equal(nothing('a_test.go', 'package a\nfunc TestA(t *testing.T) { if Price() != 3 { t.Fatalf("no") } }'), false);
  assert.equal(nothing('a_test.go', 'package a\nfunc ExamplePrice() {\n\tfmt.Println(Price())\n\t// Output: 3\n}'), false);
  assert.equal(nothing('spec/a_spec.rb', "it 'works' do\nend"), false);
});

test('hostile text does not make the scan slow', () => {
  const n = 40_000;
  const texts = ['import {', 'const {', 'import x ', 'import (', '\\"', "\\'", '/*', '"""', '`', 'a / ', 'a=/', '\n', '1 + ', 'assert(1,', 'expect(1).a', '1is', 'else /', 'ok ', "import { a } from 'assert';", "const { a } = require('assert');", '`${', '1and', 'or1', ' or 1']
    .flatMap((s) => [s.repeat(n), `assert(1${s.repeat(n)}`, `assert 1${s.repeat(n)} x`, `"${s.repeat(n)}`]);
  for (const file of ['a.test.js', 'test_a.py', 'a_test.go']) {
    for (const text of texts) {
      const start = performance.now();
      nothing(file, text);
      const ms = performance.now() - start;
      assert.ok(ms < 3000, `${file} took ${Math.round(ms)}ms on ${JSON.stringify(text.slice(0, 20))}`);
    }
  }
});
