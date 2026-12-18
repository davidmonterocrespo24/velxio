/**
 * A link to an example's page.
 *
 * The href is always the page's one address, with no language prefix: an
 * example's text is the same under every prefix, so each prefixed copy a
 * crawler finds is one more duplicate to read. A plain click stays in the
 * visitor's language, or does what the place it sits in does (`onOpen`: a
 * gallery card opens the example in the simulator). Opening it in a new tab,
 * copying it or following it without JavaScript all lead to the page.
 */
import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useLocalizedHref } from '../../i18n/useLocalizedNavigate';
import { examplePath } from './examplePath';

interface Props {
  id: string;
  onOpen?: () => void;
  className?: string;
  children: React.ReactNode;
}

export const ExampleLink: React.FC<Props> = ({ id, onOpen, className, children }) => {
  const navigate = useNavigate();
  const localize = useLocalizedHref();
  const onClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    // The card around the link has a click of its own.
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (onOpen) onOpen();
    else navigate(localize(examplePath(id)));
  };
  return (
    <a href={examplePath(id)} className={className} onClick={onClick}>
      {children}
    </a>
  );
};
