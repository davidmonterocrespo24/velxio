// @vitest-environment jsdom
/**
 * What the gallery teaches about wiring is right (2026-12-22): no LED or button
 * on a pin its program never names, no sensor on another pin than its
 * program's, no module without its supply, no buzzer the wrong way round.
 * helpers/exampleWiring.ts says how an example is read.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

// The part catalogue asks for its file as it loads: answer with the file itself.
await vi.hoisted(async () => {
  const { readFileSync } = await import('node:fs');
  const catalogue = readFileSync(`${process.cwd()}/public/components-metadata.json`, 'utf-8');
  globalThis.fetch = async () => new Response(catalogue);
});

import '../elements-register';
import { exampleProjects, type ExampleProject } from '../data/examples';
import ComponentRegistry from '../services/ComponentRegistry';
import { powerPinsOfPart } from '../simulation/verify/partPowerPins';
import { exampleCanvas, exampleWiringFaults, pinsNamed } from './helpers/exampleWiring';

/**
 * What the reader names and is left as it is. The list may only shrink: a new
 * example is wired right, and an entry whose example is repaired goes.
 */
const ACCEPTED: Record<string, string> = {
  // Wrong, still to be repaired.
  'pico-servo pico-sv1 pad-not-in-program': 'the program and the text say GP15, the wire is on GP3',
  'tft-display tft1 no-supply': 'VCC has no wire',
  'tft-display tft1 no-ground': 'GND has no wire',
  'lcd-hello lcd1 no-supply': 'VDD has no wire (nor have V0, RW, A and K)',
  'lcd-hello lcd1 no-ground': 'VSS has no wire',
  'i2c-rtc-read rtc1 no-supply': "wired to a pin VCC the part does not have: its supply is 5V",
  // Right.
  'schottky-reverse-protection d1 pad-not-in-program': 'A0 is where the reader measures, the program reads nothing',
};

const powerPins = (metadataId: string, properties: Record<string, unknown>) =>
  powerPinsOfPart({ id: '', metadataId, properties });

beforeAll(async () => {
  // jsdom has no ImageData, and an OLED element builds one.
  if (typeof (globalThis as { ImageData?: unknown }).ImageData === 'undefined') {
    const native = document.createElement('canvas').getContext('2d')?.createImageData(1, 1);
    if (native) (globalThis as { ImageData?: unknown }).ImageData = native.constructor;
  }
  await ComponentRegistry.loadPromise;
});

/** A Pico with these parts ("id: type") and wires ("part:pin pad", "part:pin part:pin"). */
const pico = (code: string, parts: string[], wires: string[], python = false) => {
  const end = (e: string) => ({
    componentId: e.includes(':') ? e.slice(0, e.indexOf(':')) : 'arduino-uno', // the loader's name for the only board
    pinName: e.slice(e.indexOf(':') + 1),
  });
  return exampleWiringFaults(
    {
      id: 'x',
      boardType: 'raspberry-pi-pico',
      languageMode: python ? 'micropython' : undefined,
      code,
      components: parts.map((p) => ({ id: p.split(': ')[0], type: p.split(': ')[1], x: 0, y: 0, properties: {} })),
      wires: wires.map((w, i) => ({ id: `w${i}`, start: end(w.split(' ')[0]!), end: end(w.split(' ')[1]!), color: '' })),
    } as unknown as ExampleProject,
    powerPins,
  ).map((f) => `${f.key.slice(2)}: ${f.detail}`);
};

describe('the reader of an example', () => {
  it('an LED or a button on a pin the program never names', () => {
    const led = ['r: wokwi-resistor', 'l: wokwi-led'];
    const wires = ['r:1 GP2', 'r:2 l:A', 'l:C GND.1'];
    const blink = (pin: string) => `void setup() { pinMode(${pin}, OUTPUT); }\nvoid loop() { digitalWrite(${pin}, HIGH); delay(2); }`;
    expect(pico(blink('LED_BUILTIN'), led, wires)).toEqual(['r pad-not-in-program: resistor 1 on GP2']);
    expect(pico(blink('2'), led, wires)).toEqual([]);
    // A comment and a text that name the pin do not drive it.
    expect(pico(`// LED on GP2\n${blink('LED_BUILTIN')}\nconst char* t = "the LED is on GP2";`, led, wires)).toHaveLength(1);
    const button = 'from machine import Pin\nb = Pin(14, Pin.IN, Pin.PULL_UP)\n';
    expect(pico(button, ['b: wokwi-pushbutton'], ['b:1.l GP14', 'b:2.l GND.1'], true)).toEqual([]);
    expect(pico(button, ['b: wokwi-pushbutton'], ['b:1.l GP15', 'b:2.l GND.1'], true)).toEqual([
      'b pad-not-in-program: pushbutton 1.l on GP15',
    ]);
  });

  it('a sensor on another pin than the one the program calls by its name', () => {
    const code = '#define TRIG_PIN 17\n#define ECHO_PIN 18\nvoid setup() { pinMode(TRIG_PIN, OUTPUT); pinMode(ECHO_PIN, INPUT); }';
    const feed = ['s:VCC 3V3', 's:GND GND.1'];
    expect(pico(code, ['s: wokwi-hc-sr04'], [...feed, 's:TRIG GP17', 's:ECHO GP18'])).toEqual([]);
    expect(pico(code, ['s: wokwi-hc-sr04'], [...feed, 's:TRIG GP18', 's:ECHO GP17'])).toEqual([
      's other-pad-in-program: hc-sr04 TRIG on GP18, the program says 17',
      's other-pad-in-program: hc-sr04 ECHO on GP17, the program says 18',
    ]);
    expect(pico(code, ['s: wokwi-hc-sr04'], [...feed, 's:TRIG GP5', 's:ECHO GP6'])).toEqual([
      's pad-not-in-program: hc-sr04 TRIG on GP5',
      's pad-not-in-program: hc-sr04 ECHO on GP6',
    ]);
  });

  it('a module without its supply or its ground', () => {
    const code = 'void setup() { pinMode(16, INPUT); }';
    const pir = ['s: wokwi-pir-motion-sensor'];
    expect(pico(code, pir, ['s:OUT GP16', 's:VCC 3V3', 's:GND GND.1'])).toEqual([]);
    expect(pico(code, pir, ['s:OUT GP16', 's:GND GND.1'])).toEqual(['s no-supply: pir-motion-sensor: VCC']);
    expect(pico(code, pir, ['s:OUT GP16', 's:VCC 3V3'])).toEqual(['s no-ground: pir-motion-sensor: GND']);
    // A bus's own pads need no name in the program: Wire.begin() takes them.
    const wire = '#include <Wire.h>\nvoid setup() { Wire.begin(); }';
    const clock = ['s:5V 3V3', 's:GND GND.1'];
    expect(pico(wire, ['s: wokwi-ds1307'], [...clock, 's:SDA GP4', 's:SCL GP5'])).toEqual([]);
    expect(pico(wire, ['s: wokwi-ds1307'], [...clock, 's:SDA GP14', 's:SCL GP15'])).toHaveLength(2);
  });

  it('a buzzer the wrong way round: 1 is the black lead, 2 the red one', () => {
    const code = 'void setup() { tone(8, 440); }';
    const bz = ['b: wokwi-buzzer'];
    expect(pico(code, bz, ['b:2 GP8', 'b:1 GND.1'])).toEqual([]);
    expect(pico(code, bz, ['b:1 GP8', 'b:2 3V3'])).toEqual([]);
    expect(pico(code, bz, ['b:1 GP8', 'b:2 GND.1'])).toEqual(['b buzzer-backwards: the red lead (2) is on ground']);
    expect(pico(code, bz, ['b:2 GP8', 'b:1 3V3'])).toEqual(['b buzzer-backwards: the black lead (1) is on a supply']);
  });

  it('says nothing of a program that names a pin it cannot read', () => {
    expect(pinsNamed({ id: 'b', kind: 'arduino-uno', code: 'void setup() { pinMode(PB12, OUTPUT); }', python: false })).toBeNull();
  });
});

describe('the wiring of the gallery', () => {
  it('names no fault but the accepted ones, and those still stand', () => {
    const found = exampleProjects.flatMap((e) => exampleWiringFaults(e, powerPins));
    expect(found.filter((f) => !(f.key in ACCEPTED)).map((f) => `${f.key}: ${f.detail}`)).toEqual([]);
    const keys = new Set(found.map((f) => f.key));
    expect(Object.keys(ACCEPTED).filter((k) => !keys.has(k)), 'repaired: take it off the list').toEqual([]);
  });

  it('is read whole: hardly a program it cannot follow', () => {
    const programs = exampleProjects.flatMap((e) => exampleCanvas(e).boards.filter((b) => b.code.trim()));
    const unread = programs.filter((b) => !pinsNamed(b));
    expect(programs.length).toBeGreaterThan(200); // 256 on 2026-12-22
    expect(unread.map((b) => b.kind)).toEqual([]);
  });
});
