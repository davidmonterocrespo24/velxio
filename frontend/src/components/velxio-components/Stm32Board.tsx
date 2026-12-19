import './Stm32BluePillElement';
import { createElement, useEffect, useRef } from 'react';
import type { BoardKind, BoardLedVisuals } from '../../types/board';

interface Stm32BoardProps {
  id: string;
  x: number;
  y: number;
  boardKind: BoardKind;
  /** The on-board LEDs' visual state, keyed by LED id; see BOARD_ONBOARD_LEDS. */
  onboardLeds?: BoardLedVisuals;
  /** The board runs: its power LED is lit. */
  powered?: boolean;
}

/** Thin React wrapper over the STM32 board Web Components (rule 6a): the tag is the kind's. */
export const Stm32Board = ({
  id,
  x,
  y,
  boardKind,
  onboardLeds,
  powered = false,
}: Stm32BoardProps) => {
  const ref = useRef<HTMLElement & { onboardLeds?: BoardLedVisuals; powered?: boolean }>(null);

  useEffect(() => {
    if (!ref.current) return;
    ref.current.onboardLeds = onboardLeds;
    ref.current.powered = powered;
  }, [onboardLeds, powered]);

  return createElement(`velxio-${boardKind}`, {
    id,
    ref,
    style: { position: 'absolute', left: x, top: y },
  });
};
