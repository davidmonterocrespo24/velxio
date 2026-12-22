// @vitest-environment node
/** The colours of the code on the page of an example (utils/codePieces.ts). */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { exampleProjects } from '../data/examples';
import { codePieces, type CodeKind } from '../utils/codePieces';
import { exampleView } from '../utils/exampleView';

/** The pieces of a kind, in order. */
const of = (file: string, code: string, kind: CodeKind | undefined): string[] =>
  codePieces(file, code)
    .filter((p) => p.kind === kind)
    .map((p) => p.text.trim());

describe('C++', () => {
  const code = [
    '#include <Servo.h>',
    '#define LED 13 // the "lamp"',
    "/* it's two",
    '   lines */',
    'Servo arm;',
    'const uint8_t mask = 0xF0;',
    'void setup() {',
    '  Serial.begin(115200);',
    "  digitalWrite(LED_BUILTIN, HIGH); // don't",
    '  Serial.println("http://x \\" y");',
    "  char c = 'a'; float f = 1.5e-3f;",
    '}',
  ].join('\n');

  it('tells the kinds apart', () => {
    expect(of('a.ino', code, 'comment')).toEqual(['// the "lamp"', "/* it's two\n   lines */", "// don't"]);
    expect(of('a.ino', code, 'directive')).toEqual(['#include', '#define']);
    expect(of('a.ino', code, 'string')).toEqual(['<Servo.h>', '"http://x \\" y"', "'a'"]);
    expect(of('a.ino', code, 'number')).toEqual(['13', '0xF0', '115200', '1.5e-3f']);
    expect(of('a.ino', code, 'keyword')).toEqual(['const', 'void', 'char', 'float']);
    expect(of('a.ino', code, 'type')).toEqual(['Servo', 'uint8_t', 'Serial', 'Serial']);
    expect(of('a.ino', code, 'function')).toEqual(['setup', 'begin', 'digitalWrite', 'println']);
    expect(of('a.ino', code, 'constant')).toEqual(['LED', 'LED_BUILTIN', 'HIGH']);
  });

  it('takes a name with a capital for a function where it is called, and for a type elsewhere', () => {
    const code = 'void Forward() { pixel.Color(uint8_t(9)); }\nAdafruit_SSD1306 display(128);';
    expect(of('a.ino', code, 'function')).toEqual(['Forward', 'Color', 'display']);
    expect(of('a.ino', code, 'type')).toEqual(['uint8_t', 'Adafruit_SSD1306']);
  });

  it('keeps a page of HTML inside its raw string', () => {
    const page = 'const char p[] = R"rawliteral(<a href="x">// no )" yet</a>)rawliteral"; int n = 1;';
    expect(of('a.ino', page, 'string')).toEqual(['R"rawliteral(<a href="x">// no )" yet</a>)rawliteral"']);
    expect(of('a.ino', page, 'keyword')).toEqual(['const', 'char', 'int']);
  });

  it('colours what the page cut in the middle, to its end', () => {
    expect(of('a.ino', 'int a;\n/* a long\nstory', 'comment')).toEqual(['/* a long\nstory']);
    expect(of('a.ino', 'x = R"(one\ntwo', 'string')).toEqual(['R"(one\ntwo']);
  });

  it('ends a quote that is never closed with its line', () => {
    expect(of('a.ino', 'a = "open\nint b;', 'keyword')).toEqual(['int']);
  });
});

describe('Python', () => {
  const code = [
    '"""Blink # not a comment',
    'twice"""',
    'from machine import Pin  # the pins',
    '@decorated.twice',
    'def blink(n):',
    "    print(f'{n} times', 0x1F, 1_000)",
    '    return None',
  ].join('\n');

  it('tells the kinds apart', () => {
    expect(of('main.py', code, 'string')).toEqual(['"""Blink # not a comment\ntwice"""', "f'{n} times'"]);
    expect(of('main.py', code, 'comment')).toEqual(['# the pins']);
    expect(of('main.py', code, 'directive')).toEqual(['@decorated.twice']);
    expect(of('main.py', code, 'keyword')).toEqual(['from', 'import', 'def', 'return', 'None']);
    expect(of('main.py', code, 'function')).toEqual(['blink', 'print']);
    expect(of('main.py', code, 'type')).toEqual(['Pin']);
    expect(of('main.py', code, 'number')).toEqual(['0x1F', '1_000']);
    expect(of('main.py', 'led = Pin(2)\nadc_t = led', 'type')).toEqual(['Pin']);
  });
});

describe('assembly', () => {
  it('tells the instruction, the place and the number apart', () => {
    const code = '; walk the bit\n        ORG 0x0000\nloop:\n        LD   A, 80h ; start\n        JR   loop';
    expect(of('rom.s', code, 'comment')).toEqual(['; walk the bit', '; start']);
    expect(of('rom.s', code, 'directive')).toEqual(['ORG']);
    expect(of('rom.s', code, 'function')).toEqual(['loop:']);
    expect(of('rom.s', code, 'keyword')).toEqual(['LD', 'JR']);
    expect(of('rom.s', code, 'number')).toEqual(['0x0000', '80h']);
  });
});

describe('every example', () => {
  it('reads the same with colours, has some, and no two bare pieces in a row', () => {
    for (const example of exampleProjects)
      for (const f of exampleView(example).source.shown) {
        const pieces = codePieces(f.name, f.content);
        expect(pieces.map((p) => p.text).join('') === f.content, `${example.id} ${f.name}`).toBe(true);
        expect(pieces.some((p, i) => !p.text || (!p.kind && i > 0 && !pieces[i - 1].kind)), `${example.id} ${f.name}`).toBe(false);
        expect(pieces.some((p) => p.kind), `${example.id} ${f.name}`).toBe(true);
      }
  });

  it('reads the text once, whatever the text', { timeout: 60_000 }, () => {
    // Four times the text takes four times the time; a pattern that looks to the
    // end from every place takes sixteen. The processor's time, not the clock's:
    // the limit was 2 s for all of these and a loaded machine passed it (2.7 s at
    // a load of 30), while such a pattern costs 0.6 to 2.6 s and a longer limit
    // lets it by.
    const time = (file: string, text: string) => {
      const from = process.cpuUsage();
      codePieces(file, text);
      const { user, system } = process.cpuUsage(from);
      return (user + system) / 1000;
    };
    for (const hostile of ['/*', '"\\', 'R"(', "'''", '1.', '  ', '#include <'])
      for (const file of ['a.ino', 'a.py', 'a.s']) {
        const short = hostile.repeat(5_000);
        const limit = 20 + 8 * Math.min(time(file, short), time(file, short), time(file, short));
        const long = hostile.repeat(20_000);
        let took = time(file, long);
        for (let again = 0; again < 2 && took > limit; again++) took = Math.min(took, time(file, long));
        expect(took, `${JSON.stringify(hostile)} in ${file}`).toBeLessThan(limit);
      }
  });
});

describe('the styles', () => {
  it('has a colour for every kind', () => {
    const css = readFileSync(new URL('../components/examples/ExampleDetail.css', import.meta.url), 'utf-8');
    const kinds: Record<CodeKind, true> = {
      comment: true, string: true, number: true, keyword: true, directive: true, type: true, function: true, constant: true,
    };
    for (const kind of Object.keys(kinds)) expect(css).toMatch(new RegExp(`\\.exd-${kind} \\{\\s+color: #`));
  });
});
