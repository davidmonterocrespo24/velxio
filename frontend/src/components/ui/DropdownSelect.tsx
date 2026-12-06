import { Children, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';

interface DropdownSelectProps extends Pick<ButtonHTMLAttributes<HTMLButtonElement>,
  'id' | 'className' | 'disabled' | 'style' | 'title' | 'aria-label' | 'aria-labelledby' | 'aria-describedby'
> {
  value: string | number;
  compact?: boolean;
  align?: 'left' | 'right';
  children: ReactNode;
  onValueChange: (value: string) => void;
}

type SelectOption = { value: string | number; children: ReactNode; disabled?: boolean };

export function DropdownSelect({
  id, value, children, onValueChange, className, disabled, compact, align,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  ...attributes
}: DropdownSelectProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const options = Children.toArray(children)
    .filter((child): child is ReactElement<SelectOption> => isValidElement<SelectOption>(child) && child.type === 'option')
    .map((option) => option.props);
  const selected = options.find((option) => String(option.value) === String(value));
  const compactClass = compact ? 'dropdown-select--compact' : '';
  const triggerClass = ['dropdown-select', compactClass, className].filter(Boolean).join(' ');
  const [open, setOpen] = useState(false);
  const [hasAssociatedLabel, setHasAssociatedLabel] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ text: '', time: 0 });
  const listId = `${controlId}-options`;
  const valueId = `${controlId}-value`;

  useLayoutEffect(() => {
    setHasAssociatedLabel(Boolean(trigger.current?.labels?.length));
  }, [controlId]);

  useEffect(() => {
    if (!open) return;
    const list = popup.current;
    const closeOnLayoutChange = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && list?.contains(target)) return;
      if (event.type === 'scroll' && target instanceof Node && !target.contains(trigger.current)) return;
      list?.hidePopover();
    };
    const keepWheel = (event: WheelEvent) => {
      event.stopPropagation();
      if (event.ctrlKey) event.preventDefault();
    };
    list?.addEventListener('wheel', keepWheel, { passive: false });
    window.addEventListener('resize', closeOnLayoutChange);
    window.addEventListener('scroll', closeOnLayoutChange, true);
    return () => {
      list?.removeEventListener('wheel', keepWheel);
      window.removeEventListener('resize', closeOnLayoutChange);
      window.removeEventListener('scroll', closeOnLayoutChange, true);
    };
  }, [open]);

  if (typeof HTMLElement === 'undefined' || typeof HTMLElement.prototype.showPopover !== 'function') {
    return (
      <select
        {...attributes}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        id={controlId}
        className={`${triggerClass} dropdown-select-native`}
        disabled={disabled || options.length === 0}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
      >
        {children}
      </select>
    );
  }

  const describedBy = [
    ariaDescribedBy,
    ariaLabel || ariaLabelledBy || hasAssociatedLabel ? valueId : null,
  ].filter(Boolean).join(' ') || undefined;

  const close = () => {
    popup.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };

  return (
    <>
      <button
        {...attributes}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={describedBy}
        ref={trigger}
        id={controlId}
        type="button"
        className={`${triggerClass} dropdown-select-trigger`}
        disabled={disabled || options.length === 0}
        popoverTarget={listId}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && popup.current?.matches(':popover-open')) {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          event.stopPropagation();
          if (!popup.current?.matches(':popover-open')) event.currentTarget.click();
        }}
      >
        <span id={valueId}>{selected?.children ?? options[0]?.children}</span>
        <ChevronDown size={15} aria-hidden />
      </button>
      <div
        ref={popup}
        id={listId}
        popover="auto"
        className={`dropdown-select-options dropdown-panel ${compactClass}`.trimEnd()}
        role="listbox"
        aria-labelledby={ariaLabelledBy ?? controlId}
        onBeforeToggle={(event) => {
          const button = trigger.current;
          if (event.newState !== 'open' || !button) return;
          const rect = button.getBoundingClientRect();
          const container = button.parentElement;
          const bounds = container?.getBoundingClientRect() ?? rect;
          const style = container && getComputedStyle(container);
          const leftGap = rect.left - bounds.left - (style ? parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth) : 0);
          const rightGap = bounds.right - rect.right - (style ? parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth) : 0);
          const fillsContainer = leftGap < 1 && rightGap < 1;
          const preferredWidth = fillsContainer ? rect.width : compact ? 120 : 144;
          const width = Math.min(Math.max(rect.width, preferredWidth), window.innerWidth - 16);
          const alignRight = align ? align === 'right' : rightGap + 1 < leftGap;
          const left = alignRight ? rect.right - width : rect.left;
          const below = window.innerHeight - rect.bottom - 12;
          const above = rect.top - 12;
          const desiredHeight = Math.min(280, options.length * (compact ? 22 : 30) + 10);
          const openAbove = below < desiredHeight && above > below;
          Object.assign(event.currentTarget.style, {
            top: openAbove ? 'auto' : `${rect.bottom + 4}px`,
            bottom: openAbove ? `${window.innerHeight - rect.top + 4}px` : 'auto',
            left: `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`,
            width: `${width}px`,
            maxHeight: `${Math.max(0, Math.min(280, openAbove ? above : below))}px`,
          });
        }}
        onToggle={(event) => {
          const visible = event.newState === 'open';
          setOpen(visible);
          if (visible) {
            const list = event.currentTarget;
            typeahead.current = { text: '', time: 0 };
            (list.querySelector<HTMLButtonElement>('[aria-selected="true"]:enabled') ?? list.querySelector<HTMLButtonElement>('button:enabled'))?.focus();
          }
        }}
        onBlur={(event) => {
          if (event.relatedTarget && event.relatedTarget !== trigger.current &&
            !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.hidePopover();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          if (event.key === 'Backspace' || event.key === 'Delete') {
            event.stopPropagation();
            return;
          }
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
          const focused = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (event.key.length === 1 && event.key.trim() && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            event.stopPropagation();
            const time = Date.now();
            const key = event.key.toLocaleLowerCase();
            const previous = typeahead.current;
            const text = time - previous.time < 500 && previous.text !== key ? previous.text + key : key;
            typeahead.current = { text, time };
            const start = text.length > 1 ? Math.max(0, focused) : focused + 1;
            const ordered = [...buttons.slice(start), ...buttons.slice(0, start)];
            ordered.find((button) => button.textContent?.trim().toLocaleLowerCase().startsWith(text))?.focus();
            return;
          }
          if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
            focused + (event.key === 'ArrowUp' ? -1 : 1);
          buttons[Math.max(0, Math.min(next, buttons.length - 1))]?.focus();
        }}
      >
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={option === selected}
            disabled={option.disabled}
            onClick={() => {
              close();
              if (option !== selected) onValueChange(String(option.value));
            }}
          >
            <span>{option.children}</span>
            {option === selected && <Check size={14} aria-hidden />}
          </button>
        ))}
      </div>
    </>
  );
}
