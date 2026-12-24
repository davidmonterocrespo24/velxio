/**
 * deckGroups: what a deck falls apart into, and what a part of it takes along.
 * (That it solves to the volts it has in the whole: read-back-plan.test.ts.)
 */
import { describe, expect, it } from 'vitest';
import { readDeck, type Deck } from '../simulation/spice/deckGroups';

function read(lines: string[]): Deck {
  const deck = readDeck(['* a deck', ...lines, '.op', '.end'].join('\n'));
  expect(deck).not.toBeNull();
  return deck!;
}

/** The groups as sorted lists of nodes, sorted. */
const partsOf = (deck: Deck): string[] =>
  deck.groups.map((g) => [...g.nodes].sort().join(' ')).sort();

describe('readDeck: what belongs together', () => {
  it('joins the nodes of a card, and nothing across ground or a supply', () => {
    const deck = read([
      'V_VCC_RAIL vcc_rail 0 DC 5',
      'R_a n0 vcc_rail 4.7k',
      'R_b n1 vcc_rail 4.7k',
      'R_c n1 n2 220',
      'R_d n2 0 10k',
      'R_e vcc_rail 0 1k',
    ]);
    expect(partsOf(deck)).toEqual(['n0', 'n1 n2']);
    expect(deck.groupOf('vcc_rail')).toBeUndefined();
    expect(deck.groupOf('0')).toBeUndefined();
    expect(deck.groupOf('N1')).toBe(deck.groupOf('n2'));
    expect(deck.heldAt('vcc_rail')).toBe(5);
  });

  it('joins what a card only senses', () => {
    expect(partsOf(read(['M_q d g 0 M2N7000', 'R_g g x 1k']))).toEqual(['d g x']);
    expect(partsOf(read(['S_no a b c 0 RELAY']))).toEqual(['a b c']);
    expect(partsOf(read(['E_op out 0 p n 1e6']))).toEqual(['n out p']);
    expect(
      partsOf(read(['B_u y 0 V = 5 * (0.5*(1+tanh((V(a)-2.5)/0.05))) * u(V( b , c )-1)'])),
    ).toEqual(['a b c y']);
    expect(partsOf(read(['X_u1 in1 in2 vp 0 out LM358', 'Q_t c b e MODEL', 'D_z k a DZ']))).toEqual(
      ['a k', 'b c e', 'in1 in2 out vp'],
    );
  });

  it('joins a source with whoever reads its current', () => {
    // An optocoupler: no node of the LED's side is on the transistor's card.
    const opto = [
      'V_u1_sense a mid DC 0',
      'D_u1_led mid 0 DLED',
      'F_u1_pt c base V_u1_sense 0.005',
      'Q_u1 c base 0 QPT',
    ];
    expect(partsOf(read(opto))).toEqual(['a base c mid']);
    expect(partsOf(read(['V_x a b DC 0', 'B_y y 0 V = 12 - max(i(V_x)-2, 0)']))).toEqual(['a b y']);
    // Whoever reads what a rail gives feels all that hangs from it.
    const rail = ['V_VCC_RAIL vcc_rail 0 DC 5', 'R_a n0 vcc_rail 1k', 'R_b n1 vcc_rail 1k'];
    expect(partsOf(read(rail))).toEqual(['n0', 'n1']);
    expect(partsOf(read([...rail, 'F_m m 0 V_VCC_RAIL 1']))).toEqual(['m n0 n1 vcc_rail']);
  });

  it('says which node moves which: over what conducts, and from what a card looks at', () => {
    const moves = (lines: string[], ...pairs: string[]) => {
      const deck = read(lines);
      return pairs.map((pair) => deck.moves(...(pair.split(' > ') as [string, string])));
    };
    const driver = ['B_o o 0 V = 5 * u(V(in)-2) * u(V(en)-2)', 'R_o o back 1k'];
    expect(moves(driver, 'in > back', 'EN > o', 'back > in', 'in > en')).toEqual([
      true,
      true,
      false,
      false,
    ]);
    // One stage behind the other.
    expect(moves([...driver, 'E_e e 0 back 0 2'], 'in > e', 'e > back')).toEqual([true, false]);
    expect(moves(['M_q d g s 0 M2N7000'], 'g > d', 's > d', 'd > g')).toEqual([true, true, false]);
    expect(moves(['S_no a b c 0 RELAY'], 'c > a', 'b > a', 'a > c')).toEqual([true, true, false]);
    expect(moves(['Q_t c b 0 MODEL', 'R_a c x 1k'], 'x > b', 'b > x')).toEqual([true, true]);
    const opto = ['V_s a mid DC 0', 'D_l mid 0 DLED', 'F_p c 0 V_s 0.005'];
    expect(moves(opto, 'a > c', 'c > a')).toEqual([true, false]);
  });

  it('says of a group whether anything in it stores or moves', () => {
    const steady = (lines: string[]) => read(lines).groups.map((g) => g.steady);
    expect(steady(['R_a n0 0 1k'])).toEqual([true]);
    expect(steady(['R_a n0 0 1k', 'C_c1 n0 0 100n'])).toEqual([false]);
    expect(steady(['L_coil n0 0 20m'])).toEqual([false]);
    expect(steady(['V_sg n0 0 SIN(0 5 50)', 'R_a n0 0 1k'])).toEqual([false]);
    expect(steady(['B_ps n0 0 V = 5*sin(6.28*50*time)'])).toEqual([false]);
    // The input of a gate on a loop is 3 pF: settled in a nanosecond.
    expect(steady(['Cin_g1 n0 0 3p', 'R_a n0 0 1k'])).toEqual([true]);
    // A source that moves is no rail.
    expect(partsOf(read(['V_sg n0 0 SIN(0 5 50)', 'R_a n0 n1 1k', 'R_b n0 n2 1k']))).toEqual([
      'n0 n1 n2',
    ]);
  });

  it('does not guess at an element it does not know', () => {
    expect(readDeck('* a deck\nA_x [n0 n1] n2 dgate\n.end')).toBeNull();
    expect(readDeck('* a deck\nR_a n0\n.end')).toBeNull();
  });
});

describe('readDeck: a group on its own', () => {
  const lines = [
    'V_VCC_RAIL vcc_rail 0 DC 5',
    'V_UNUSED aux_rail_9 0 DC 9',
    'V_led_sense n0 mid DC 0',
    'D_led mid 0 LED_RED',
    'R_led n0 vcc_rail 220',
    'B_g y 0 V = 5 * u(V(n0)-1)',
    'R_far far 0 1k',
    'X_u1 far 0 SUB',
    '.model LED_RED D(Is=1e-20 N=1.7)',
    '.model LED_BLUE D(Is=1e-26 N=2)',
    '.subckt SUB a b',
    'D_in a b DIN',
    '.ends SUB',
    '.model DIN D(Is=1e-14)',
  ];
  const cutAt = (node: string) => {
    const deck = read(lines);
    return deck.cut(deck.groupOf(node)!);
  };

  it('has its cards, the supplies they touch and the models they use', () => {
    expect(cutAt('n0')).toEqual([
      'V_VCC_RAIL vcc_rail 0 DC 5',
      'V_led_sense n0 mid DC 0',
      'D_led mid 0 LED_RED',
      'R_led n0 vcc_rail 220',
      'B_g y 0 V = 5 * u(V(n0)-1)',
      '.model LED_RED D(Is=1e-20 N=1.7)',
    ]);
  });

  it('takes along what a model of its own uses', () => {
    expect(cutAt('far').join('\n')).toMatch(/\.ends SUB\n\.model DIN/);
    expect(cutAt('far').join('\n')).not.toContain('LED_RED');
  });

  it('knows the volts of a supply, on either side of its source', () => {
    const deck = read(['V_a n0 0 DC 3.3', 'V_b 0 n1 DC 12', 'V_c n2 n0 DC 0', 'R_a n2 n1 1k']);
    expect(['n0', 'N1', 'n2', '0', 'nowhere'].map((n) => deck.heldAt(n))).toEqual([
      3.3,
      -12,
      undefined,
      0,
      undefined,
    ]);
  });
});
