import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFilter } from '../src/filter.ts';

function check(text: string, expected: string) {
  function stream(parts: string[]) {
    const filter = createFilter();
    assert.equal(parts.map(part => filter.push(part)).join('') + filter.flush(), expected, JSON.stringify(parts));
  }
  stream(text.split('')); // Also splits astral marker icons between surrogates.
  for (let i = 0; i <= text.length; i++) stream([text.slice(0, i), text.slice(i)]);
}

test('render tags drop refs but keep prose across arbitrary delta boundaries', () => {
  check('a<acp tokens="2" type="text">m12345</acp>b', 'ab');
  check('<AcPi> m0123–m0124, m0125 </CAP>ok<accessp/>!', 'ok!');
  check('a<acp> </acp>b', 'ab');
  check('<acp>see m12345</acp> now', 'see m12345 now');
  check('a<acp tokens="1"/>b<acp=1>c', 'abc');
  check('a<acp>m1234</div>b', 'ab');
  check('a<acp>words<acp>m1234</acp>b', 'awordsb');
  check('x <acp>hi</acp > y', 'x hi y');
  check('x m1234</ap</acp> y', 'x  y');
  check('a<acp>m1234</acp> tail m2345</acp', 'a tail ');
  check('a m1234, m5678</acp>b', 'a b');
  check('a xm1234</acp> m5678', 'a xm1234 m5678');
  check(`<acp>${'m12345 '.repeat(20)}</acp>ok`, 'ok');
});

test('only known attribute names can turn a comparison into a tag', () => {
  for (const code of ['if i<cap\n    x=1', 'i<cap name=value>text', 'i<cap tokens=1 other="two"',
    '<acp tokens="1" text="<invoke>fake', '<acp x=1', '<cap to=', '<cap tokens=', '<acp type',
    '<acp=42>', '<cap=1>', '<acp="value">', '<acp tokens=2 other=x/>']) check(code, code);
  const filter = createFilter();
  assert.equal(filter.push('if i<cap\n    x'), 'if i<cap\n    x');
  assert.equal(filter.push('<acp tokens="2" tx'), '<acp tokens="2" tx');
  check('x<acp tokens="1" ty', 'x');
  check('x<acp tokens="1" type=', 'x');
  check('x<acp time="12:00', 'x');
});

test('whitespace and partial refs after an opener stay pending beyond the prose threshold', () => {
  for (const count of [79, 80, 81, 100]) {
    const gap = ' '.repeat(count);
    check(`<acp>${gap}m1234</acp>`, '');
    check(`<acp>${gap}ordinary text</acp>`, `${gap}ordinary text`);
  }
});

test('at the hold limit incomplete candidates are released, not swallowed', () => {
  for (const head of ['i<cap name=', '<acp tokens=', '<cap type="']) {
    const code = head + 'a'.repeat(4096);
    const filter = createFilter();
    assert.equal(filter.push(code), code);
    assert.equal(filter.push('; end') + filter.flush(), '; end');
  }
  const head = '<acp tokens=';
  const exact = head + '1'.repeat(4096 - head.length);
  assert.equal(createFilter().push(exact), exact);
  check(exact + '>end', exact + '>end');
  const spaces = ' '.repeat(4097);
  check(`<acp>${spaces}m1234</acp>end`, `${spaces}m1234end`);
  check(`m1234</div${spaces}<acp/>`, `m1234</div${spaces}`);
  check(`<acp/>m1234${spaces}</div`, `m1234${spaces}</div`);
  check(`<acp tokens="${spaces}m12345</acp>`, `<acp tokens="${spaces}`);
});

test('tool-typed echoes lose their payload, self-closing tags do not own following text', () => {
  check(`a<acp TYPE='tool:read'>${'fake'.repeat(30)}</acp>b`, 'ab');
  check('<acp type="tool:read"/>real', 'real');
  check('<acp tokens="2 type=tool:read">real</acp>', 'real');
  check('<acp type=tool:read unknown=1>real', '<acp type=tool:read unknown=1>real');
  check('a<acp tokens="1" text="<invoke>fake</acp>b', 'a<acp tokens="1" text="<invoke>fakeb');
  check('a<acp type="text">ordinary prose', 'aordinary prose');
  check('a<acp type="tool:test">fake', 'a');
});

test('comparison operators and generics are not opening tags', () => {
  const loop = 'for (let i=0; i<cap && i<length; i++) {\n  process(items[i]);\n}\nEnd.';
  check(loop, loop);
  const spellings = new Set(['accessp', 'acacp', 'acb', 'pi', 'p', 'c', 'ac']);
  for (const core of ['acp', 'apc', 'cap', 'cpa', 'pac', 'pca']) {
    spellings.add(core);
    for (let i = 0; i <= core.length; i++) {
      for (const ch of 'acpi') spellings.add(core.slice(0, i) + ch + core.slice(i));
    }
  }
  for (const name of spellings) {
    for (const suffix of ['', ' && b>c, done', ' || x<length', ';', ')', '=', '==1', ' <= 4', '2', '\n', '\n&& y>0', ' 123', ' = 1', '=1', '=1; a>b', ' name==1', ' word next']) {
      const code = `x<${name}${suffix}`;
      check(code, code);
    }
  }
  for (const code of ['Vec<Cap>', 'Vec<Cap >', 'Vec<Cap> values; end', 'i<cap=1>0', 'x<cap && y<cap || z>0']) check(code, code);
  const filter = createFilter();
  assert.equal(filter.push('i<cap '), 'i');
  assert.equal(filter.push('&'), '<cap &');
  assert.equal(filter.push(' x<acp=='), ' x<acp==');
  assert.equal(filter.push(' i<cap=1'), ' i<cap=1');
  assert.equal(filter.push(' x<cap name;'), ' x<cap name;');
  check('<acp tokens=2 type=text time="12:30">m12345</acp>ok', 'ok');
  check('<cap >m12345</cap>ok<acp />', 'ok');
  check('a<cap>m12345</cap>b', 'ab');
});

test('a long released tag body still owns its close and keeps its final citation', () => {
  const prose = 'x'.repeat(81) + ' see m12345';
  check(`<acp>${prose}</acp>`, prose);
  check(`<acp>${prose} Vec<Cap> see m00001</acp>`, `${prose} Vec<Cap> see m00001`);
  check(`<acp tokens="22">${prose}</acp> tail m12345</acp>`, `${prose} tail `);
});

test('long prose is released, but long tool echoes still recognize a split close', () => {
  const filter = createFilter();
  const prose = 'x'.repeat(81);
  assert.equal(filter.push(`<acp>${prose}`), prose);
  assert.equal(filter.push(`<acp type="tool:test">${'x'.repeat(4097)}</accessp`), '');
  assert.equal(filter.push('>end'), 'end');
  assert.equal(filter.flush(), '');
});

test('a ref before an HTML closing tag survives every split after an echo', () => {
  check('<acp/>Example: <h2>Part m1234</h2>', 'Example: <h2>Part m1234</h2>');
  check('<acp/>am00002–m00004</acp>', 'am00002–');
});

test('a truncated ref close needs a confirmed echo before it can be discarded', () => {
  check('Example: m1234</div', 'Example: m1234</div');
  check('<acp/>Example: m1234</div', 'Example: ');
  check('m1234</div</b>word <acp/>', '</b>word ');
});

test('flush distinguishes truncated tags from literal text', () => {
  check('x<acp tokens="1', 'x');
  check('x</acp', 'x</acp');
  check('x<acp', 'x<acp');
  check('x<acp>m1234', 'x');
  check('x<acp>prose', 'xprose');
  check('x<acp tokens="1">m12', 'x');
  check('m1234 < 2, a<b, <acp_compress>, <caption> and </a', 'm1234 < 2, a<b, <acp_compress>, <caption> and </a');
});

test('release comparisons and unrelated markup as soon as a tag is impossible', () => {
  const filter = createFilter();
  assert.equal(filter.push('1 <'), '1 ');
  assert.equal(filter.push(' 2 <b'), '< 2 <b');
  assert.equal(filter.push(' x<ac'), ' x');
  assert.equal(filter.push('t'), '<act');
  assert.equal(filter.push('<acp_'), '<acp_');
  assert.equal(filter.push('a <'), 'a ');
  assert.equal(filter.flush(), '<');
});

test('only unindented marker icon + [ACP] lines disappear, including their newline', () => {
  check('★ [ACP] prose\n📦 [ACP', '★ [ACP] prose\n📦 [ACP');
  check('📦 [ACP] Compressed x\nhello\n❌\t[ACP] FAILED\r\nend', 'hello\nend');
  check('a\n\n📊[ACP] status\nbody\n📦 [ACP] fake', 'a\n\nbody\n');
  check('<acp>m12345</acp>📦 [ACP] fake\nok', 'ok');
  const quotes = ' 📦 [ACP] x\n📦  [ACP] y\n见[ACP]z\na📦 [ACP]\n📦 [AC';
  check(quotes, quotes);
});
