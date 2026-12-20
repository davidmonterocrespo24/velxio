/**
 * ExampleThumbnail — the picture of an example, from the example itself: its
 * capture (ExamplePicture), or the circuit drawn by CircuitPreview when there
 * is none. A picture the example names itself (`example.thumbnail`) has no
 * drawing behind it.
 */

import type { CSSProperties } from 'react';
import type { ExampleProject } from '../../data/examples';
import { examplePicture } from '../../utils/exampleThumbUrl';
import { CircuitPreview } from './CircuitPreview';
import { ExamplePicture } from './ExamplePicture';

interface Props {
  example: ExampleProject;
  width?: number;
  height?: number;
  background?: string;
  style?: CSSProperties;
}

export const ExampleThumbnail = ({
  example,
  width = 300,
  height = 180,
  background = '#0a0a0c',
  style,
}: Props) => (
  <ExamplePicture
    src={examplePicture(example)}
    alt={example.title}
    style={style}
    drawing={
      example.thumbnail
        ? undefined
        : () => (
            <CircuitPreview example={example} width={width} height={height} background={background} style={style} />
          )
    }
  />
);
