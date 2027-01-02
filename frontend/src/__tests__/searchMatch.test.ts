import { describe, it, expect } from 'vitest';
import {
  editDistance,
  matchesSearch,
  normalizeSearchText,
  parseSearchQuery,
  prepareSearchFields,
  rankBySearch,
  scoreSearch,
} from '../utils/searchMatch';
import { expandSearchToken } from '../utils/searchSynonyms';

interface Part {
  id: string;
  name: string;
  tags: string;
  keywords: string;
  description?: string;
}

const CATALOGUE: Part[] = [
  { id: 'led', name: 'LED', tags: 'led', keywords: 'led light diode indicator lamp' },
  { id: 'led-ring', name: 'LED Ring', tags: 'led ring', keywords: 'neopixel ws2812 rgb' },
  { id: 'rgb-led', name: 'RGB Led', tags: 'rgb led', keywords: 'rgb led color light' },
  { id: 'dht22', name: 'DHT22', tags: 'dht22', keywords: 'temperature humidity sensor' },
  {
    id: 'hc-sr04',
    name: 'HC-SR04',
    tags: 'hc-sr04 hc sr04',
    keywords: 'ultrasonic distance sensor sonar',
  },
  {
    id: 'potentiometer',
    name: 'Potentiometer',
    tags: 'potentiometer',
    keywords: 'pot knob dial variable resistor analog input',
  },
  { id: 'pushbutton', name: 'Pushbutton', tags: 'pushbutton', keywords: 'push button switch' },
  { id: 'logic-gate-and', name: 'AND Gate', tags: 'logic gate and', keywords: 'logic gate' },
  { id: 'logic-gate-or', name: 'OR Gate', tags: 'logic gate or', keywords: 'logic gate' },
  {
    id: 'pir',
    name: 'PIR Motion Sensor',
    tags: 'pir motion sensor',
    keywords: 'presence movement',
    description: 'Detects motion; often paired with an LED to show a hit.',
  },
];

const fields = (p: Part) =>
  prepareSearchFields([
    { text: p.name, weight: 3 },
    { text: p.id, weight: 2.5 },
    { text: p.tags, weight: 2.5 },
    { text: p.keywords, weight: 2 },
    { text: p.description ?? '', weight: 1 },
  ]);

const ids = (query: string) => rankBySearch(CATALOGUE, query, fields).map((p) => p.id);

describe('normalizeSearchText', () => {
  it('lower-cases, strips accents and folds punctuation to single spaces', () => {
    expect(normalizeSearchText('  Botón  Pulsador ')).toBe('boton pulsador');
    expect(normalizeSearchText('HC-SR04')).toBe('hc sr04');
    expect(normalizeSearchText('ePaper 1.54" (200×200, B/W)')).toBe('epaper 1 54 200 200 b w');
    expect(normalizeSearchText('Resistor 4.7 kΩ')).toBe('resistor 4 7 kohm');
    expect(normalizeSearchText('Cap. 1 µF')).toBe('cap 1 uf');
  });

  it('preserves non-Latin Unicode letters and digits for localized search', () => {
    expect(normalizeSearchText('Резистор 10 кОм')).toBe('резистор 10 ком');
    expect(normalizeSearchText('电阻 (10kΩ)')).toBe('电阻 10kohm');
    expect(normalizeSearchText('抵抗器 1/4W')).toBe('抵抗器 1 4w');
  });
});

describe('editDistance', () => {
  it('counts substitutions, insertions, deletions and adjacent swaps', () => {
    expect(editDistance('kitten', 'kitten', 3)).toBe(0);
    expect(editDistance('kitten', 'sitten', 3)).toBe(1);
    expect(editDistance('arduno', 'arduino', 3)).toBe(1);
    expect(editDistance('ardiuno', 'arduino', 3)).toBe(1);
    expect(editDistance('kitten', 'sitting', 3)).toBe(3);
  });
  it('gives up early past the budget', () => {
    expect(editDistance('abc', 'xyzxyz', 1)).toBe(2);
    expect(editDistance('potentiometer', 'buzzer', 2)).toBe(3);
  });
});

describe('parseSearchQuery', () => {
  it('is null for a blank query', () => {
    expect(parseSearchQuery('')).toBeNull();
    expect(parseSearchQuery('   ')).toBeNull();
  });
  it('marks stopwords optional unless the whole query is stopwords', () => {
    const q = parseSearchQuery('sensor de temperatura')!;
    expect(q.tokens.map((t) => t.required)).toEqual([true, false, true]);
    const gates = parseSearchQuery('and')!;
    expect(gates.tokens[0].required).toBe(true);
  });
  it('treats "module" and "breakout" as filler, but not "board" or "shield"', () => {
    const required = (query: string) => parseSearchQuery(query)!.tokens.map((t) => t.required);
    expect(required('oled module')).toEqual([true, false]);
    expect(required('sensor modules')).toEqual([true, false]);
    expect(required('pressure breakout')).toEqual([true, false]);
    expect(required('modulo rele')).toEqual([false, true]);
    expect(required('relais modul')).toEqual([true, false]);
    // A whole query of filler is still searched as typed.
    expect(required('module')).toEqual([true]);
    // These name a real kind of part: relaxing them floods the result.
    expect(required('grove shield')).toEqual([true, true]);
    expect(required('dev board')).toEqual([true, true]);
  });
  it('expands a token through the synonym table, itself first', () => {
    expect(expandSearchToken('temperatura')[0]).toBe('temperatura');
    expect(expandSearchToken('temperatura')).toContain('temperature');
    expect(expandSearchToken('botones')).toContain('pushbutton');
    expect(expandSearchToken('zzz')).toEqual(['zzz']);
  });
});

describe('rankBySearch', () => {
  it('returns everything, in order, for a blank query', () => {
    expect(ids('')).toEqual(CATALOGUE.map((p) => p.id));
  });

  it('returns nothing for a word that matches nowhere', () => {
    expect(ids('zzqqxx')).toEqual([]);
  });

  it('matches partial words', () => {
    expect(ids('temp')).toEqual(['dht22']);
    expect(ids('ultra')).toEqual(['hc-sr04']);
    expect(ids('poten')).toEqual(['potentiometer']);
  });

  it('matches every word independently, in any order', () => {
    expect(ids('sensor motion')).toEqual(['pir']);
    expect(ids('motion sensor')).toEqual(['pir']);
    expect(ids('sensor humidity')).toEqual(['dht22']);
  });

  it('treats punctuation and spacing variants as the same query', () => {
    const expected = ['hc-sr04'];
    expect(ids('hc-sr04')).toEqual(expected);
    expect(ids('hc sr04')).toEqual(expected);
    expect(ids('hcsr04')).toEqual(expected);
    expect(ids('HC_SR04')).toEqual(expected);
  });

  it('survives a typo', () => {
    expect(ids('potenciometer')).toEqual(['potentiometer']);
    expect(ids('ultrasnic')).toEqual(['hc-sr04']);
    expect(ids('temperture')).toEqual(['dht22']);
  });

  it('does not let short tokens be fuzzy', () => {
    // "lcd" is one edit from "led" but a 3-letter token gets no typo budget.
    expect(ids('lcd')).toEqual([]);
  });

  it('understands other languages and aliases through synonyms', () => {
    expect(ids('temperatura')).toEqual(['dht22']);
    expect(ids('humedad')).toEqual(['dht22']);
    expect(ids('boton')).toEqual(['pushbutton']);
    expect(ids('Taster')).toEqual(['pushbutton']);
    expect(ids('bouton')).toEqual(['pushbutton']);
    expect(ids('pot')).toEqual(['potentiometer']);
    expect(ids('distancia')).toEqual(['hc-sr04']);
    expect(ids('ultraschall')).toEqual(['hc-sr04']);
    expect(ids('proximidad')).toEqual(['hc-sr04']);
    expect(ids('Näherung')).toEqual(['hc-sr04']);
  });

  it('never fails a query on a little word', () => {
    expect(ids('sensor de temperatura')).toEqual(['dht22']);
    expect(ids('sensor de proximidad')).toEqual(['hc-sr04']);
    expect(ids('the pushbutton')).toEqual(['pushbutton']);
  });

  it('ranks the part that IS the word above parts that mention it', () => {
    expect(ids('led')[0]).toBe('led');
    expect(ids('led')).toContain('pir'); // description mentions an LED, last
    expect(ids('led').indexOf('pir')).toBe(ids('led').length - 1);
    expect(ids('and gate')[0]).toBe('logic-gate-and');
    expect(ids('or gate')[0]).toBe('logic-gate-or');
  });

  it('ranks a direct hit above a synonym hit', () => {
    // "button" is literally in pushbutton's keywords and a synonym of pushbutton.
    const parsed = parseSearchQuery('button')!;
    const direct = scoreSearch(parsed, fields(CATALOGUE.find((p) => p.id === 'pushbutton')!));
    expect(direct).toBeGreaterThan(0);
    expect(scoreSearch(parsed, fields(CATALOGUE.find((p) => p.id === 'led')!))).toBe(0);
  });
});

describe('filler words and model numbers', () => {
  // None of these parts says "module" or "breakout" anywhere except the one
  // that is literally named so.
  const PARTS: Part[] = [
    {
      id: 'ssd1306',
      name: 'SSD1306 OLED',
      tags: 'ssd1306 oled',
      keywords: 'oled display screen i2c 128x64',
    },
    { id: 'relay', name: 'Relay', tags: 'relay', keywords: 'relay switch coil' },
    {
      id: 'relay-module',
      name: 'Relay Module',
      tags: 'relay module',
      keywords: 'relay switch optocoupler',
    },
    { id: 'bme280', name: 'BME280', tags: 'bme280', keywords: 'temperature pressure i2c' },
    { id: 'mcp4725', name: 'MCP4725 DAC', tags: 'mcp4725 dac', keywords: 'dac analog output i2c' },
  ];
  const find = (query: string) => rankBySearch(PARTS, query, fields).map((p) => p.id);

  it('does not fail a query on "module" or "breakout"', () => {
    expect(find('oled module')).toEqual(['ssd1306']);
    expect(find('oled modules')).toEqual(['ssd1306']);
    expect(find('bme280 breakout')).toEqual(['bme280']);
    expect(find('modulo oled')).toEqual(['ssd1306']);
    expect(find('modul oled')).toEqual(['ssd1306']);
  });

  it('still scores the filler word where a part does carry it', () => {
    expect(find('relay module')).toEqual(['relay-module', 'relay']);
    expect(find('modulo rele')).toEqual(['relay-module', 'relay']);
    expect(find('module')).toEqual(['relay-module']);
  });

  it('does not take a model number for a typo in the first digits of another', () => {
    // "mcp42" is one edit from "mcp47", the start of "mcp4725": another chip.
    expect(find('mcp42')).toEqual([]);
    // A real prefix of the model number still finds it.
    expect(find('mcp47')).toEqual(['mcp4725']);
    expect(find('mcp4725')).toEqual(['mcp4725']);
  });

  it('does not take a model number for another one digit away', () => {
    // Each is one edit from a chip the catalog has, and each is another chip:
    // a 16-channel mux, a buffer whose enable is active HIGH, a 12-bit ADC.
    const chips = [
      { id: 'cd4017', name: 'CD4017 Decade Counter', tags: 'cd4017 4017', keywords: 'counter' },
      { id: '74hct125', name: '74HCT125 Quad Buffer', tags: '74hct125 74hc125', keywords: 'buffer' },
      { id: 'ads1115', name: 'ADS1115 ADC', tags: 'ads1115', keywords: 'adc i2c' },
    ];
    const findChip = (query: string) => rankBySearch(chips, query, fields).map((p) => p.id);
    expect(findChip('cd4067')).toEqual([]);
    expect(findChip('74hc126')).toEqual([]);
    expect(findChip('ads1015')).toEqual([]);
    expect(findChip('74hct125')).toEqual(['74hct125']);
    // A digit fewer is another model too; a letter more is still a typo.
    expect(findChip('ads115')).toEqual([]);
    expect(findChip('adss1115')).toEqual(['ads1115']);
  });

  it('still rescues a typo in a whole model number', () => {
    expect(find('ssd1036')).toEqual(['ssd1306']);
    expect(find('bme208')).toEqual(['bme280']);
  });

  it('still forgives a typo in the first letters of a word without digits', () => {
    expect(ids('potenz')).toEqual(['potentiometer']);
  });
});

describe('a project, by what people call it', () => {
  const PROJECTS: Part[] = [
    { id: 'parking', name: 'Smart parking', tags: 'parking barrier servo', keywords: '' },
    { id: 'greenhouse', name: 'Smart greenhouse', tags: 'greenhouse irrigation', keywords: '' },
    { id: 'door', name: 'Door lock', tags: 'door keypad code', keywords: '' },
    { id: 'gate', name: 'NAND', tags: 'logic gate', keywords: '' },
  ];
  const found = (query: string) => rankBySearch(PROJECTS, query, fields).map((p) => p.id);

  it('in the languages of the site', () => {
    for (const query of [
      'estacionamiento inteligente',
      'aparcamiento con barrera',
      'estacionamento com cancela',
      'Parkhaus Schranke',
      'parcheggio con sbarra',
    ])
      expect(found(query), query).toEqual(['parking']);
    for (const query of ['invernadero', 'riego', 'estufa', 'serre', 'Gewächshaus', 'serra'])
      expect(found(query), query).toEqual(['greenhouse']);
    expect(found('cerradura con clave')).toEqual(['door']);
  });

  it('with the words people add to any project', () => {
    expect(found('smart parking system')).toEqual(['parking']);
    expect(found('invernadero automatico')).toEqual(['greenhouse']);
    expect(found('fechadura eletrônica')).toEqual(['door']);
  });

  it('a "puerta" is a door, and a logic gate as before', () => {
    expect(found('puerta').sort()).toEqual(['door', 'gate']);
    expect(found('puerta con teclado')).toEqual(['door']);
  });
});

describe('matchesSearch', () => {
  it('is a yes/no over a few strings', () => {
    expect(matchesSearch('', ['ESP32 DevKit V1'])).toBe(true);
    expect(matchesSearch('esp32', ['ESP32 DevKit V1'])).toBe(true);
    expect(matchesSearch('esp 32', ['ESP32 DevKit V1'])).toBe(true);
    expect(matchesSearch('devkit', ['ESP32 DevKit V1'])).toBe(true);
    expect(matchesSearch('pico', ['ESP32 DevKit V1'])).toBe(false);
    expect(matchesSearch('rp2040', ['Raspberry Pi Pico', 'raspberry-pi-pico', 'rp2040'])).toBe(
      true,
    );
  });
});

describe('bilingual primary name fields', () => {
  it('awards exact-name phrase bonuses to either localized or English alias', () => {
    const items = [
      { id: 'led-ring', names: ['LED Ring'] },
      { id: 'led', names: ['Leuchtdiode', 'LED'] },
    ];
    const rank = (q: string) =>
      rankBySearch(items, q, (item) =>
        prepareSearchFields(item.names.map((text) => ({ text, weight: 3, primary: true }))),
      ).map((i) => i.id);

    expect(rank('led')).toEqual(['led', 'led-ring']);
    expect(rank('leuchtdiode')).toEqual(['led']);
  });
});
