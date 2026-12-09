import { useEffect, useRef } from 'react';
import raspberryPi3Svg from '../../assets/Raspberry_Pi_3_illustration.svg';
import { buildPi40PinHeader } from './pi40PinHeader';

interface RaspberryPi3Props {
  id?: string;
  x?: number;
  y?: number;
}

// Raspberry Pi 3 GPIO 40-pin header (2 rows x 20 columns), in CSS pixels
// relative to the top-left of the board image rendered at 320 x 205 px,
// measured on the pads of Raspberry_Pi_3_illustration.svg: column 1 (pin 1 /
// pin 2) at x 35.8, pitch 8.89, the edge row (even pins: 5V, 5V, GND...) at
// y 6.3 and the inner row (odd pins: 3V3, GPIO2...) at y 15.2. The old numbers
// (x from 15, pitch 9) put the first two columns on the mounting hole, so
// every pin answered to the pad two columns over.
const PI3_HEADER = { xStart: 35.8, xStep: 8.89, yEdge: 6.3, yInner: 15.2 };

export const RaspberryPi3 = ({ id = 'raspberry-pi-3', x = 0, y = 0 }: RaspberryPi3Props) => {
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    if (imgRef.current) {
      (imgRef.current as any).pinInfo = buildPi40PinHeader(PI3_HEADER);
    }
  }, []);

  return (
    <img
      ref={imgRef}
      id={id}
      src={raspberryPi3Svg}
      alt="Raspberry Pi 3"
      style={{
        position: 'absolute',
        left: `${x}px`,
        top: `${y}px`,
        width: '320px',
        height: '205px',
        display: 'block',
        userSelect: 'none',
        pointerEvents: 'none',
      }}
    />
  );
};
