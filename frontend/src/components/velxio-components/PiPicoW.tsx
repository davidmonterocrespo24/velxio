import './PiPicoWElement';

interface PiPicoWProps {
  id?: string;
  x?: number;
  y?: number;
}

declare global {
  namespace JSX {
    interface IntrinsicElements {
      'velxio-pi-pico-w': any;
      'velxio-pi-pico': any;
    }
  }
}

export const PiPicoW = ({ id = 'pi-pico-w', x = 0, y = 0 }: PiPicoWProps) => (
  <velxio-pi-pico-w id={id} style={{ position: 'absolute', left: `${x}px`, top: `${y}px` }} />
);

/** The Pico (no W): same pads as the Pico W, its own picture. */
export const PiPico = ({ id = 'raspberry-pi-pico', x = 0, y = 0 }: PiPicoWProps) => (
  <velxio-pi-pico id={id} style={{ position: 'absolute', left: `${x}px`, top: `${y}px` }} />
);
