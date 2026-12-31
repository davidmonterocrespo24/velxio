/**
 * The canvas starts each remote board once per simulation session.
 *
 * Production, 2026-09: a Raspberry Pi whose script finished in ~200 ms was
 * restarted by the canvas about five times a second for as long as another
 * board kept the simulation running (sessions of 5,964 and 8,664 runs). A
 * script that ends on a real Pi stays ended.
 */
import { describe, it, expect } from 'vitest';

import {
  cameAlong,
  boardStartAsked,
  newRemoteBoardMemory,
  remoteBoardActions,
  remoteBoardsFollow,
  type CanvasBoardState,
  type RemoteBoardMemory,
} from '../simulation/remoteBoardAutostart';

describe('remoteBoardActions', () => {
  it('starts every stopped remote board when the simulation starts', () => {
    const started = new Set<string>();
    expect(remoteBoardActions(true, [{ id: 'pi', running: false }, { id: 'esp', running: false }], started))
      .toEqual({ start: ['pi', 'esp'], stop: [] });
  });

  it('does not restart a board whose own run ended while the simulation runs', () => {
    const started = new Set<string>();
    remoteBoardActions(true, [{ id: 'pi', running: false }], started);
    // the store flipped it to running, then the script finished
    remoteBoardActions(true, [{ id: 'pi', running: true }], started);
    for (let i = 0; i < 50; i++) {
      expect(remoteBoardActions(true, [{ id: 'pi', running: false }], started)).toEqual({ start: [], stop: [] });
    }
  });

  it('does not restart a board the toolbar started, once it finishes', () => {
    const started = new Set<string>();
    remoteBoardActions(true, [{ id: 'pi', running: true }], started);
    expect(remoteBoardActions(true, [{ id: 'pi', running: false }], started).start).toEqual([]);
  });

  it('starts a board added while the simulation runs, once', () => {
    const started = new Set<string>();
    remoteBoardActions(true, [{ id: 'pi', running: true }], started);
    expect(remoteBoardActions(true, [{ id: 'pi', running: true }, { id: 'pi2', running: false }], started).start)
      .toEqual(['pi2']);
    expect(remoteBoardActions(true, [{ id: 'pi', running: true }, { id: 'pi2', running: false }], started).start)
      .toEqual([]);
  });

  it('stops the running boards when the simulation stops, and the next Run starts them again', () => {
    const started = new Set<string>();
    remoteBoardActions(true, [{ id: 'pi', running: false }], started);
    expect(remoteBoardActions(false, [{ id: 'pi', running: true }], started)).toEqual({ start: [], stop: ['pi'] });
    expect(remoteBoardActions(true, [{ id: 'pi', running: false }], started).start).toEqual(['pi']);
  });
});

describe('remoteBoardsFollow', () => {
  const uno = (running: boolean, id = 'uno') => ({ id, boardKind: 'arduino-uno', running });
  const esp = (running: boolean, id = 'esp') => ({ id, boardKind: 'esp32', running });
  const pi = (running: boolean) => ({ id: 'pi', boardKind: 'raspberry-pi-4', running });

  /**
   * One look of the canvas at its boards, as its effect does it: the boards it
   * is told to start are started, and it says of each whether it runs. Those
   * in `refused` do not.
   */
  function look(
    memory: RemoteBoardMemory,
    selectedRuns: boolean,
    boards: CanvasBoardState[],
    refused: string[] = [],
  ): { start: string[]; stop: string[] } {
    const actions = remoteBoardsFollow(selectedRuns, boards, memory);
    for (const id of actions.start) cameAlong(memory, id, !refused.includes(id));
    return actions;
  }

  it.each(['raspberry-pi-3', 'raspberry-pi-4', 'raspberry-pi-5', 'esp32', 'esp32-s3', 'esp32-c3'])(
    'a %s that nobody started comes along with the selected board that runs',
    (boardKind) => {
      const memory = newRemoteBoardMemory();
      expect(look(memory, true, [uno(true), { id: 'remote', boardKind, running: false }])).toEqual({
        start: ['remote'],
        stop: [],
      });
    },
  );

  it('a board of another kind does not come along', () => {
    const pico = { id: 'pico', boardKind: 'raspberry-pi-pico', running: false };
    expect(look(newRemoteBoardMemory(), true, [uno(true), pico])).toEqual({ start: [], stop: [] });
  });

  it('nothing starts while no board runs, whatever the flag of the selected board says', () => {
    expect(look(newRemoteBoardMemory(), false, [uno(false), esp(false)])).toEqual({
      start: [],
      stop: [],
    });
    expect(look(newRemoteBoardMemory(), true, [uno(false), esp(false)])).toEqual({
      start: [],
      stop: [],
    });
  });

  it('nothing comes along while the selected board is one that does not run', () => {
    const memory = newRemoteBoardMemory();
    expect(look(memory, false, [uno(true), esp(false)])).toEqual({ start: [], stop: [] });
    // and it does once the board that runs is the selected one
    expect(look(memory, true, [uno(true), esp(false)])).toEqual({ start: ['esp'], stop: [] });
  });

  it('the board that came along is started once, and leaves with the board it came with', () => {
    const memory = newRemoteBoardMemory();
    expect(look(memory, true, [uno(true), esp(false)]).start).toEqual(['esp']);
    expect(look(memory, true, [uno(true), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, false, [uno(false), esp(true)])).toEqual({ start: [], stop: ['esp'] });
    expect(look(memory, false, [uno(false), esp(false)])).toEqual({ start: [], stop: [] });
  });

  it('every board that came along leaves when the board they came with stops', () => {
    const memory = newRemoteBoardMemory();
    expect(look(memory, true, [uno(true), esp(false), pi(false)]).start).toEqual(['esp', 'pi']);
    expect(look(memory, false, [uno(false), esp(true), pi(true)])).toEqual({
      start: [],
      stop: ['esp', 'pi'],
    });
  });

  it('it leaves with the board it came with when it is the selected one too', () => {
    const memory = newRemoteBoardMemory();
    look(memory, true, [uno(true), esp(false)]);
    // the board that came along is selected, and runs: the selected board runs
    expect(look(memory, true, [uno(true), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, true, [uno(false), esp(true)])).toEqual({ start: [], stop: ['esp'] });
  });

  it('a board that somebody started is not stopped when another one stops', () => {
    const memory = newRemoteBoardMemory();
    // both started by somebody: neither came along
    expect(look(memory, true, [uno(true), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, false, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, true, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
  });

  it('a board that somebody started is not stopped when a board that does not run is selected', () => {
    const memory = newRemoteBoardMemory();
    expect(look(memory, true, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, false, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
  });

  it('a board whose run has ended is not started again by a click on it and a click back', () => {
    const memory = newRemoteBoardMemory();
    look(memory, true, [uno(true), pi(true)]);
    expect(look(memory, true, [uno(true), pi(false)])).toEqual({ start: [], stop: [] });
    // the Pi is selected, then the Uno again
    expect(look(memory, false, [uno(true), pi(false)])).toEqual({ start: [], stop: [] });
    expect(look(memory, true, [uno(true), pi(false)])).toEqual({ start: [], stop: [] });
  });

  it('a board that came along and whose run has ended is not started again in the session either', () => {
    const memory = newRemoteBoardMemory();
    expect(look(memory, true, [uno(true), pi(false)]).start).toEqual(['pi']);
    look(memory, true, [uno(true), pi(true)]);
    // its script ends: it stays ended
    expect(look(memory, true, [uno(true), pi(false)])).toEqual({ start: [], stop: [] });
    expect(look(memory, false, [uno(true), pi(false)])).toEqual({ start: [], stop: [] });
    expect(look(memory, true, [uno(true), pi(false)])).toEqual({ start: [], stop: [] });
  });

  it('a board that ran while the selected one did not is not started again either', () => {
    const memory = newRemoteBoardMemory();
    // somebody started the Pi while the Uno, which is selected, did not run
    expect(look(memory, false, [uno(false), pi(true), esp(true)])).toEqual({ start: [], stop: [] });
    // its script ends, and then the Uno is started
    expect(look(memory, false, [uno(false), pi(false), esp(true)])).toEqual({
      start: [],
      stop: [],
    });
    expect(look(memory, true, [uno(true), pi(false), esp(true)])).toEqual({ start: [], stop: [] });
  });

  it('a board that somebody started brings the others along, and they leave with it', () => {
    const memory = newRemoteBoardMemory();
    expect(look(memory, true, [esp(true), pi(false)])).toEqual({ start: ['pi'], stop: [] });
    expect(look(memory, false, [esp(false), pi(true)])).toEqual({ start: [], stop: ['pi'] });
  });

  it('the board that came along stays while one of two boards that somebody started runs', () => {
    const memory = newRemoteBoardMemory();
    look(memory, true, [uno(true), uno(true, 'uno-2'), esp(false)]);
    expect(look(memory, false, [uno(false), uno(true, 'uno-2'), esp(true)])).toEqual({
      start: [],
      stop: [],
    });
    expect(look(memory, false, [uno(false), uno(false, 'uno-2'), esp(true)])).toEqual({
      start: [],
      stop: ['esp'],
    });
  });

  it('after the session, the board that came along can be started by itself, and comes along again', () => {
    const memory = newRemoteBoardMemory();
    look(memory, true, [uno(true), esp(false)]);
    look(memory, false, [uno(false), esp(true)]);
    expect(look(memory, false, [uno(false), esp(false)])).toEqual({ start: [], stop: [] });
    // somebody starts it alone: it is a board that somebody started
    expect(look(memory, false, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, false, [uno(false), esp(false)])).toEqual({ start: [], stop: [] });
    // and the next Run of the other board brings it along again
    expect(look(memory, true, [uno(true), esp(false)]).start).toEqual(['esp']);
  });

  it("the board that came along is the canvas's for that run: started again by somebody, it stays when the other board stops", () => {
    const memory = newRemoteBoardMemory();
    look(memory, true, [uno(true), esp(false)]);
    look(memory, true, [uno(true), esp(true)]);
    // somebody stops it, and starts it again
    expect(look(memory, false, [uno(true), esp(false)])).toEqual({ start: [], stop: [] });
    expect(look(memory, true, [uno(true), esp(true)])).toEqual({ start: [], stop: [] });
    // the board it came with goes off: this run is not the canvas's to stop
    expect(look(memory, true, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
  });

  it('a board that came along and that somebody asks to start again is theirs, though it ran at both looks', () => {
    const memory = newRemoteBoardMemory();
    look(memory, true, [uno(true), esp(false)]);
    // Started again while it ran, or stopped and started before the canvas
    // looked again: the store says that a start was asked.
    boardStartAsked('esp', memory);
    expect(look(memory, true, [uno(true), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, true, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
  });

  it('a start that is asked of one board says nothing of another that came along', () => {
    const memory = newRemoteBoardMemory();
    look(memory, true, [uno(true), esp(false), pi(false)]);
    boardStartAsked('esp', memory);
    expect(look(memory, false, [uno(false), esp(true), pi(true)])).toEqual({
      start: [],
      stop: [],
    });
    // The ESP32 is somebody's and keeps the session on. Once it stops, the Pi leaves.
    expect(look(memory, false, [uno(false), esp(false), pi(true)])).toEqual({
      start: [],
      stop: ['pi'],
    });
  });

  it("a board whose start did not take is not the canvas's, and is not asked again in the session", () => {
    const memory = newRemoteBoardMemory();
    expect(look(memory, true, [uno(true), esp(false)], ['esp']).start).toEqual(['esp']);
    expect(look(memory, true, [uno(true), esp(false)])).toEqual({ start: [], stop: [] });
    // it runs later: somebody started it, or a start that waited has landed
    expect(look(memory, true, [uno(true), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, false, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
  });

  it('a board that left the canvas is forgotten: one that comes under its id is a new board', () => {
    const memory = newRemoteBoardMemory();
    look(memory, true, [uno(true), esp(false)]);
    look(memory, true, [uno(true), esp(true)]);
    look(memory, true, [uno(true)]);
    // new under the old id: it comes along, once
    expect(look(memory, true, [uno(true), esp(false)], ['esp']).start).toEqual(['esp']);
    expect(look(memory, true, [uno(true), esp(false)]).start).toEqual([]);
    // and one that somebody starts under the id of a board that came along is nobody's follower
    look(memory, true, [uno(true)]);
    expect(look(memory, true, [uno(true), esp(true)])).toEqual({ start: [], stop: [] });
    expect(look(memory, false, [uno(false), esp(true)])).toEqual({ start: [], stop: [] });
  });

  it('a board that becomes a board of another kind is forgotten: it counts as any board that somebody started', () => {
    const memory = newRemoteBoardMemory();
    const other = (running: boolean) => esp(running, 'other');
    // two boards come along with the Uno
    expect(look(memory, true, [uno(true), esp(false), other(false)]).start).toEqual([
      'esp',
      'other',
    ]);
    look(memory, true, [uno(true), esp(true), other(true)]);
    // one of them is made an Uno while it runs (a project file changes the kind of the selected board)
    const changed = { id: 'esp', boardKind: 'arduino-uno', running: true };
    expect(look(memory, true, [uno(true), changed, other(true)])).toEqual({ start: [], stop: [] });
    // the Uno it came with stops: the changed board runs, so the session goes on
    expect(look(memory, true, [uno(false), changed, other(true)])).toEqual({ start: [], stop: [] });
    // and it ends when that one stops too
    expect(look(memory, false, [uno(false), { ...changed, running: false }, other(true)])).toEqual({
      start: [],
      stop: ['other'],
    });
  });
});
