import { cloneElement, isValidElement, useId, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import styles from './Tooltip.module.css';
import { formatKeys } from '@/shared/utils/keys';

interface TooltipProps {
  content: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: ReactElement;
  delay?: number;
}

/** Lightweight tooltip rendered in a portal so it is never clipped by scroll containers. */
export function Tooltip({ content, side = 'bottom', children, delay = 350 }: TooltipProps) {
  const id = useId();
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tip = useRef<HTMLDivElement>(null);
  // Kept inside the window (a small popup, or a control at its edge): moved in by what sticks out.
  const [shift, setShift] = useState({ x: 0, y: 0 });
  const anchor = useRef<DOMRect | null>(null);
  // Corrections made for the current hint. The shift is worked out from where the hint sat before
  // any shift, so one correction is normally enough; the cap stops a hint that cannot fit (a window
  // smaller than the hint, e.g. a popup squeezed by a Remote Desktop session) from moving back and
  // forth until React gives up ("Maximum update depth exceeded") and the page crashes.
  const fixes = useRef(0);
  useLayoutEffect(() => {
    if (!pos || !tip.current || fixes.current >= 3) return;
    const r = tip.current.getBoundingClientRect();
    const m = 6;
    const a = anchor.current;
    const w = window.innerWidth;
    const h = window.innerHeight;
    // Edges of the hint without the current shift.
    const left = r.left - shift.x;
    const right = r.right - shift.x;
    const top = r.top - shift.y;
    const bottom = r.bottom - shift.y;
    // Wider than its button: start where the button starts (left half of the window) or end where
    // it ends (right half) — tidy in columns of cards — then keep it inside the window.
    let x = 0;
    if ((side === 'top' || side === 'bottom') && a && r.width > a.width + 1) {
      x = a.left + a.width / 2 < w / 2 ? a.left - left : a.right - right;
    }
    // Inside the window; when it cannot fit at all, its start (left / top) stays visible.
    if (right + x > w - m) x = w - m - right;
    if (left + x < m) x = m - left;
    let y = 0;
    if (bottom + y > h - m) y = h - m - bottom;
    if (top + y < m) y = m - top;
    if (Math.abs(x - shift.x) > 0.5 || Math.abs(y - shift.y) > 0.5) {
      fixes.current++;
      setShift({ x, y });
    }
  }, [pos, shift.x, shift.y, side]);

  if (!isValidElement(children)) return children;

  const show = (target: HTMLElement) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const r = target.getBoundingClientRect();
      anchor.current = r;
      fixes.current = 0;
      const x = side === 'left' ? r.left - 8 : side === 'right' ? r.right + 8 : r.left + r.width / 2;
      const y = side === 'top' ? r.top - 8 : side === 'bottom' ? r.bottom + 8 : r.top + r.height / 2;
      setPos({ x, y });
    }, delay);
  };
  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    setPos(null);
    setShift({ x: 0, y: 0 });
  };

  const props = children.props as Record<string, unknown>;
  const child = cloneElement(children as ReactElement<Record<string, unknown>>, {
    'aria-describedby': pos ? id : undefined,
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
      (props.onMouseEnter as ((e: React.MouseEvent) => void) | undefined)?.(e);
      show(e.currentTarget);
    },
    onMouseLeave: (e: React.MouseEvent) => {
      (props.onMouseLeave as ((e: React.MouseEvent) => void) | undefined)?.(e);
      hide();
    },
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      (props.onFocus as ((e: React.FocusEvent) => void) | undefined)?.(e);
      if (e.currentTarget.matches(':focus-visible')) show(e.currentTarget);
    },
    onBlur: (e: React.FocusEvent) => {
      (props.onBlur as ((e: React.FocusEvent) => void) | undefined)?.(e);
      hide();
    },
    onMouseDown: (e: React.MouseEvent) => {
      (props.onMouseDown as ((e: React.MouseEvent) => void) | undefined)?.(e);
      hide();
    },
  });

  return (
    <>
      {child}
      {pos && content
        ? createPortal(
            <div ref={tip} role="tooltip" id={id} className={`${styles.tooltip} ${styles[side]}`} style={{ left: pos.x + shift.x, top: pos.y + shift.y }}>
              {typeof content === 'string' ? formatKeys(content) : content}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
