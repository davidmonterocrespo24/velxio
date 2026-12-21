/**
 * A WebAssembly text (WAT) assembler for the part of the language the custom
 * chip test fixtures use (fixtures/chip-traps/*.wat), so a test builds each
 * module from its source instead of a committed binary.
 *
 * It writes the bytes wasmtime's wat2wasm writes for the same text. The
 * fixtures' assembled-sha256.json holds the hash of each module:
 * test_chip_output_events.py checks it against wasmtime, chip-output.test.ts
 * against this assembler, so the tab and the worker run the same bytes.
 *
 * Covered:
 * - a module, named or not;
 * - types;
 * - imports of functions and of a memory;
 * - functions with inline exports, params, results and unnamed locals, with
 *   bodies in folded or flat form;
 * - a table with inline exports, and a memory;
 * - globals, mutable or not, with inline exports and a constant initializer;
 * - active element and data segments at an i32.const offset;
 * - the name section: the module's, the functions', the types' and the
 *   globals' names.
 *
 * Anything else throws: a form this file does not know must not become a
 * module that differs from its source.
 */

type Str = { readonly bytes: number[] };
type Node = string | Str | Node[];

const VALTYPES: Record<string, number> = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c };

/** Instructions with no immediate. */
const PLAIN: Record<string, number> = {
  unreachable: 0x00,
  nop: 0x01,
  drop: 0x1a,
  'i32.add': 0x6a,
  'i32.sub': 0x6b,
  'i32.div_s': 0x6d,
  'i32.rem_s': 0x6f,
  'i32.trunc_f32_s': 0xa8,
};

/** Instructions whose immediate is a local's or a global's index. */
const VARIABLE: Record<string, number> = {
  'local.get': 0x20,
  'local.set': 0x21,
  'local.tee': 0x22,
  'global.get': 0x23,
  'global.set': 0x24,
};

/** Memory instructions: opcode and natural alignment (log2 of bytes). */
const MEMORY: Record<string, [number, number]> = {
  'i32.load': [0x28, 2],
  'i32.store': [0x36, 2],
  'i32.store8': [0x3a, 0],
};

function fail(what: string): never {
  throw new Error(`wat: ${what}`);
}

function parse(text: string): Node[] {
  const stack: Node[][] = [[]];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === ';' && text[i + 1] === ';') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '(' && text[i + 1] === ';') {
      const end = text.indexOf(';)', i + 2);
      if (end < 0) fail('a block comment that does not end');
      i = end + 2;
    } else if (c === '(') {
      const list: Node[] = [];
      stack[stack.length - 1].push(list);
      stack.push(list);
      i++;
    } else if (c === ')') {
      if (stack.length === 1) fail('a ")" with no "("');
      stack.pop();
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === '"') {
      const bytes: number[] = [];
      i++;
      while (text[i] !== '"') {
        if (i >= text.length) fail('a string that does not end');
        if (text[i] === '\\') {
          const pair = text.slice(i + 1, i + 3);
          const escapes: Record<string, number> = { n: 10, t: 9, r: 13, '\\': 92, '"': 34, "'": 39 };
          if (/^[0-9a-fA-F]{2}$/.test(pair)) {
            bytes.push(parseInt(pair, 16));
            i += 3;
          } else if (text[i + 1] in escapes) {
            bytes.push(escapes[text[i + 1]]);
            i += 2;
          } else {
            fail(`an escape not covered: \\${text[i + 1]}`);
          }
        } else {
          const ch = String.fromCodePoint(text.codePointAt(i) as number);
          bytes.push(...new TextEncoder().encode(ch));
          i += ch.length;
        }
      }
      stack[stack.length - 1].push({ bytes });
      i++;
    } else {
      let j = i;
      while (j < text.length && !/[\s()";]/.test(text[j])) j++;
      stack[stack.length - 1].push(text.slice(i, j));
      i = j;
    }
  }
  if (stack.length !== 1) fail('a "(" with no ")"');
  return stack[0];
}

function u32(n: number): number[] {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) fail(`not an unsigned 32-bit number: ${n}`);
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
}

function signed(v: bigint): number[] {
  const out: number[] = [];
  for (;;) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    const done = (v === 0n && !(b & 0x40)) || (v === -1n && (b & 0x40) !== 0);
    out.push(done ? b : b | 0x80);
    if (done) return out;
  }
}

function bytesOf(s: string | Str): number[] {
  return typeof s === 'string' ? [...new TextEncoder().encode(s)] : s.bytes;
}

function name(s: string | Str): number[] {
  const b = bytesOf(s);
  return [...u32(b.length), ...b];
}

function vec(items: number[][]): number[] {
  return [...u32(items.length), ...items.flat()];
}

function section(id: number, body: number[]): number[] {
  return [id, ...u32(body.length), ...body];
}

/** An integer literal of `bits` bits: decimal or 0x hex, signed or not. */
function intLiteral(text: string, bits: 32 | 64): bigint {
  const m = /^([+-]?)(0x[0-9a-fA-F]+|[0-9]+)$/.exec(text.replace(/_/g, ''));
  if (!m) fail(`an integer literal not covered: ${text}`);
  const v = m[1] === '-' ? -BigInt(m[2]) : BigInt(m[2]);
  const range = 1n << BigInt(bits);
  if (v < -(range >> 1n) || v >= range) fail(`out of range for i${bits}: ${text}`);
  return BigInt.asIntN(bits, v);
}

function f32Literal(text: string): number[] {
  const view = new DataView(new ArrayBuffer(4));
  if (text === 'nan' || text === '+nan') view.setUint32(0, 0x7fc00000, true);
  else if (text === '-nan') view.setUint32(0, 0xffc00000, true);
  else if (/^[+-]?inf$/.test(text)) view.setFloat32(0, text.startsWith('-') ? -Infinity : Infinity, true);
  else if (/^[+-]?[0-9]+(\.[0-9]*)?([eE][+-]?[0-9]+)?$/.test(text)) view.setFloat32(0, Number(text), true);
  else fail(`an f32 literal not covered: ${text}`);
  return [...new Uint8Array(view.buffer)];
}

function isList(n: Node | undefined, head?: string): n is Node[] {
  return Array.isArray(n) && (head === undefined || n[0] === head);
}

function atom(n: Node | undefined, what: string): string {
  if (typeof n !== 'string') fail(`expected ${what}`);
  return n;
}

function id(n: Node | undefined): string | null {
  return typeof n === 'string' && n.startsWith('$') ? n.slice(1) : null;
}

type FuncType = { params: number[]; results: number[] };

function sameType(a: FuncType, b: FuncType): boolean {
  return a.params.join() === b.params.join() && a.results.join() === b.results.join();
}

/** The (param ...) and (result ...) lists at the start of `items`. */
function signature(items: Node[]): { type: FuncType; used: number } {
  const type: FuncType = { params: [], results: [] };
  let used = 0;
  for (const item of items) {
    if (!isList(item) || (item[0] !== 'param' && item[0] !== 'result')) break;
    for (const t of item.slice(1)) {
      const v = VALTYPES[atom(t, 'a value type')];
      if (v === undefined) fail(`a value type not covered (named params are not): ${String(t)}`);
      (item[0] === 'param' ? type.params : type.results).push(v);
    }
    used++;
  }
  return { type, used };
}

function encodeType(t: FuncType): number[] {
  return [0x60, ...u32(t.params.length), ...t.params, ...u32(t.results.length), ...t.results];
}

function limits(items: Node[]): number[] {
  const nums = items.map((n) => Number(intLiteral(atom(n, 'a limit'), 32)));
  if (nums.length === 1) return [0x00, ...u32(nums[0])];
  if (nums.length === 2) return [0x01, ...u32(nums[0]), ...u32(nums[1])];
  return fail('limits not covered');
}

/** Assembles `source`, one (module ...) of the covered forms. */
export function assembleWat(source: string): Uint8Array<ArrayBuffer> {
  const top = parse(source);
  if (top.length !== 1 || !isList(top[0], 'module')) fail('expected one (module ...)');
  const fields = top[0].slice(1);
  const moduleName = id(fields[0]);
  if (moduleName !== null) fields.shift();

  const types: FuncType[] = [];
  const typeIds = new Map<string, number>();
  const typeNames: Array<[number, string]> = [];
  // Explicit types come first, wherever they are written.
  for (const f of fields) {
    if (!isList(f, 'type')) continue;
    const name_ = id(f[1]);
    const def = f[name_ === null ? 1 : 2];
    if (!isList(def, 'func')) fail('a type that is not a func type');
    const { type, used } = signature(def.slice(1));
    if (used !== def.length - 1) fail('a func type with more than params and results');
    if (name_ !== null) {
      typeIds.set(name_, types.length);
      typeNames.push([types.length, name_]);
    }
    types.push(type);
  }
  // An inline signature uses the first type equal to it, else a new one.
  const typeUse = (t: FuncType): number => {
    const k = types.findIndex((u) => sameType(u, t));
    if (k >= 0) return k;
    types.push(t);
    return types.length - 1;
  };

  const imports: number[][] = [];
  const exports: number[][] = [];
  const funcs: Array<{ typeIdx: number; locals: number[]; body: Node[] }> = [];
  const funcIds = new Map<string, number>();
  const funcNames: Array<[number, string]> = [];
  const tables: number[][] = [];
  const memories: number[][] = [];
  const globals: Array<{ type: number[]; init: Node[] }> = [];
  const globalIds = new Map<string, number>();
  const globalNames: Array<[number, string]> = [];
  const later: Node[][] = []; // elem and data segments, once every function has its index
  let importedFuncs = 0;

  const inlineExports = (items: Node[], kind: number, index: number): number => {
    let used = 0;
    while (isList(items[used], 'export')) {
      const e = items[used] as Node[];
      const label = e[1];
      if (typeof label !== 'object' || Array.isArray(label)) fail('an export without a name');
      exports.push([...name(label), kind, ...u32(index)]);
      used++;
    }
    return used;
  };

  for (const f of fields) {
    if (!isList(f)) fail(`a module field that is not a list: ${String(f)}`);
    const head = f[0];
    if (head === 'type') continue;
    if (head === 'import') {
      if (funcs.length > 0) fail('an import after a function');
      const [, mod, field, desc] = f;
      if (typeof mod !== 'object' || Array.isArray(mod) || typeof field !== 'object' || Array.isArray(field)) {
        fail('an import without its two names');
      }
      if (!isList(desc)) fail('an import without what it imports');
      if (desc[0] === 'func') {
        const fid = id(desc[1]);
        const rest = desc.slice(fid === null ? 1 : 2);
        const { type, used } = signature(rest);
        if (used !== rest.length) fail('an imported function with more than params and results');
        if (fid !== null) {
          funcIds.set(fid, importedFuncs);
          funcNames.push([importedFuncs, fid]);
        }
        imports.push([...name(mod), ...name(field), 0x00, ...u32(typeUse(type))]);
        importedFuncs++;
      } else if (desc[0] === 'memory') {
        imports.push([...name(mod), ...name(field), 0x02, ...limits(desc.slice(1))]);
      } else {
        fail('an import that is not a function or a memory');
      }
    } else if (head === 'func') {
      const index = importedFuncs + funcs.length;
      const fid = id(f[1]);
      let rest = f.slice(fid === null ? 1 : 2);
      rest = rest.slice(inlineExports(rest, 0x00, index));
      if (isList(rest[0], 'type')) fail('a (type ...) use on a function');
      const { type, used } = signature(rest);
      if (fid !== null) {
        funcIds.set(fid, index);
        funcNames.push([index, fid]);
      }
      rest = rest.slice(used);
      const locals: number[] = [];
      while (isList(rest[0], 'local')) {
        for (const t of (rest.shift() as Node[]).slice(1)) {
          const v = VALTYPES[atom(t, 'a local type')];
          if (v === undefined) fail(`a local type not covered (named locals are not): ${String(t)}`);
          locals.push(v);
        }
      }
      funcs.push({ typeIdx: typeUse(type), locals, body: rest });
    } else if (head === 'table') {
      let rest = f.slice(1);
      if (id(rest[0]) !== null) fail('a named table');
      rest = rest.slice(inlineExports(rest, 0x01, tables.length));
      if (rest[rest.length - 1] !== 'funcref') fail('a table that is not of funcref');
      tables.push([0x70, ...limits(rest.slice(0, -1))]);
    } else if (head === 'memory') {
      let rest = f.slice(1);
      if (id(rest[0]) !== null) fail('a named memory');
      rest = rest.slice(inlineExports(rest, 0x02, memories.length));
      memories.push(limits(rest));
    } else if (head === 'global') {
      const index = globals.length;
      const gid = id(f[1]);
      let rest = f.slice(gid === null ? 1 : 2);
      rest = rest.slice(inlineExports(rest, 0x03, index));
      if (rest.length !== 2) fail('a global without its type and its initializer');
      const [ty, init] = rest;
      const inner = isList(ty, 'mut') ? ty : null;
      if (inner && inner.length !== 2) fail('a global type not covered');
      const valtype = VALTYPES[atom(inner ? inner[1] : ty, 'a global type')];
      if (valtype === undefined) fail('a global type not covered');
      if (!isList(init)) fail('a global initializer that is not folded');
      if (gid !== null) {
        globalIds.set(gid, index);
        globalNames.push([index, gid]);
      }
      globals.push({ type: [valtype, inner ? 0x01 : 0x00], init });
    } else if (head === 'elem' || head === 'data') {
      later.push(f);
    } else {
      fail(`a module field not covered: ${String(head)}`);
    }
  }

  const funcIndex = (n: Node | undefined): number => {
    const fid = id(n);
    if (fid !== null) return funcIds.get(fid) ?? fail(`no function $${fid}`);
    return Number(intLiteral(atom(n, 'a function'), 32));
  };
  const globalIndex = (n: Node | undefined): number => {
    const gid = id(n);
    if (gid !== null) return globalIds.get(gid) ?? fail(`no global $${gid}`);
    return Number(intLiteral(atom(n, 'a global'), 32));
  };
  const typeIndex = (n: Node | undefined): number => {
    const tid = id(n);
    if (tid !== null) return typeIds.get(tid) ?? fail(`no type $${tid}`);
    return Number(intLiteral(atom(n, 'a type'), 32));
  };

  /** The opcode of `op` and its immediates taken from `next`. */
  const instruction = (op: string, next: Node[]): { bytes: number[]; used: number } => {
    if (op in PLAIN) return { bytes: [PLAIN[op]], used: 0 };
    if (op === 'call') return { bytes: [0x10, ...u32(funcIndex(next[0]))], used: 1 };
    if (op in VARIABLE) {
      if (op.startsWith('global.')) return { bytes: [VARIABLE[op], ...u32(globalIndex(next[0]))], used: 1 };
      if (id(next[0]) !== null) fail(`a named local in ${op}`);
      return { bytes: [VARIABLE[op], ...u32(Number(intLiteral(atom(next[0], 'a local'), 32)))], used: 1 };
    }
    if (op === 'call_indirect') {
      const use = next[0];
      if (!isList(use, 'type')) fail('call_indirect without its (type ...)');
      return { bytes: [0x11, ...u32(typeIndex(use[1])), 0x00], used: 1 };
    }
    if (op === 'i32.const') return { bytes: [0x41, ...signed(intLiteral(atom(next[0], 'an i32'), 32))], used: 1 };
    if (op === 'i64.const') return { bytes: [0x42, ...signed(intLiteral(atom(next[0], 'an i64'), 64))], used: 1 };
    if (op === 'f32.const') return { bytes: [0x43, ...f32Literal(atom(next[0], 'an f32'))], used: 1 };
    if (op in MEMORY) {
      const [code, natural] = MEMORY[op];
      let offset = 0;
      let align = natural;
      let used = 0;
      for (const n of next) {
        const m = typeof n === 'string' ? /^(offset|align)=([0-9]+)$/.exec(n) : null;
        if (!m) break;
        if (m[1] === 'offset') offset = Number(m[2]);
        else align = Math.log2(Number(m[2]));
        used++;
      }
      if (!Number.isInteger(align)) fail(`an alignment that is not a power of two in ${op}`);
      return { bytes: [code, ...u32(align), ...u32(offset)], used };
    }
    return fail(`an instruction not covered: ${op}`);
  };

  const folded = (list: Node[]): number[] => {
    const op = atom(list[0], 'an instruction');
    const { bytes, used } = instruction(op, list.slice(1));
    const out: number[] = [];
    for (const operand of list.slice(1 + used)) {
      if (!isList(operand)) fail(`an operand of ${op} that is not folded: ${String(operand)}`);
      out.push(...folded(operand));
    }
    return [...out, ...bytes];
  };

  const expression = (items: Node[]): number[] => {
    const out: number[] = [];
    for (let k = 0; k < items.length; ) {
      const item = items[k++];
      if (isList(item)) {
        out.push(...folded(item));
      } else {
        const { bytes, used } = instruction(atom(item, 'an instruction'), items.slice(k));
        out.push(...bytes);
        k += used;
      }
    }
    return out;
  };

  const offsetOf = (n: Node | undefined): number[] => {
    if (!isList(n, 'i32.const')) fail('a segment offset that is not (i32.const ...)');
    return [...folded(n), 0x0b];
  };

  const elems: number[][] = [];
  const datas: number[][] = [];
  for (const f of later) {
    if (id(f[1]) !== null) fail(`a named ${String(f[0])} segment`);
    if (f[0] === 'elem') {
      elems.push([0x00, ...offsetOf(f[1]), ...vec(f.slice(2).map((n) => u32(funcIndex(n))))]);
    } else {
      const bytes = f.slice(2).flatMap((n) => {
        if (typeof n !== 'object' || Array.isArray(n)) fail('data that is not a string');
        return n.bytes;
      });
      datas.push([0x00, ...offsetOf(f[1]), ...u32(bytes.length), ...bytes]);
    }
  }

  const code = funcs.map(({ locals, body }) => {
    // The locals in runs of one type: a count and the type each.
    const runs: number[][] = [];
    for (const v of locals) {
      const last = runs[runs.length - 1];
      if (last && last[1] === v) last[0]++;
      else runs.push([1, v]);
    }
    const b = [...vec(runs.map(([n, v]) => [...u32(n), v])), ...expression(body), 0x0b];
    return [...u32(b.length), ...b];
  });

  const names: number[] = [];
  const subsection = (sid: number, body: number[]) => names.push(sid, ...u32(body.length), ...body);
  if (moduleName !== null) subsection(0, name(moduleName));
  const nameMap = (entries: Array<[number, string]>) =>
    vec([...entries].sort((a, b) => a[0] - b[0]).map(([k, n]) => [...u32(k), ...name(n)]));
  if (funcNames.length) subsection(1, nameMap(funcNames));
  if (typeNames.length) subsection(4, nameMap(typeNames));
  if (globalNames.length) subsection(7, nameMap(globalNames));

  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  if (types.length) out.push(...section(1, vec(types.map(encodeType))));
  if (imports.length) out.push(...section(2, vec(imports)));
  if (funcs.length) out.push(...section(3, vec(funcs.map((f) => u32(f.typeIdx)))));
  if (tables.length) out.push(...section(4, vec(tables)));
  if (memories.length) out.push(...section(5, vec(memories)));
  if (globals.length) out.push(...section(6, vec(globals.map((g) => [...g.type, ...folded(g.init), 0x0b]))));
  if (exports.length) out.push(...section(7, vec(exports)));
  if (elems.length) out.push(...section(9, vec(elems)));
  if (code.length) out.push(...section(10, vec(code)));
  if (datas.length) out.push(...section(11, vec(datas)));
  if (names.length) out.push(...section(0, [...name('name'), ...names]));
  return new Uint8Array(out);
}
