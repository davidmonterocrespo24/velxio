/**
 * The picture of an example (utils/exampleThumbUrl.ts): a capture of its
 * canvas, in WebP and nothing else, which some 97 % of the browsers in use
 * show.
 *
 * `drawing` is what stands in for one that does not load, as for an example
 * nobody has taken a picture of yet.
 */
import { useState, type CSSProperties, type ReactNode } from 'react';

interface Props {
  src: string;
  /** Its description; '' where the text next to it already names the example (a card). */
  alt: string;
  style?: CSSProperties;
  /** 'eager' where it is the first thing on the page; a grid of cards waits. */
  loading?: 'eager' | 'lazy';
  /** The page's largest picture: fetched before the others. */
  priority?: boolean;
  drawing?: () => ReactNode;
}

export const ExamplePicture = ({ src, alt, style, loading = 'lazy', priority = false, drawing }: Props) => {
  const [failed, setFailed] = useState(false);
  if (failed && drawing) return <>{drawing()}</>;
  return (
    <img
      src={src}
      alt={alt}
      className="example-preview-image"
      style={style}
      loading={loading}
      fetchPriority={priority ? 'high' : undefined}
      onError={drawing && (() => setFailed(true))}
    />
  );
};
