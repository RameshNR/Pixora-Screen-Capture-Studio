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
  const anchor = useRef<DOMRect | null>(null);
  // Kept inside the window (a small popup, or a control at its edge): moved in by what sticks out.
  // The move is written straight onto the hint, never into React state: an earlier version kept it in
  // state and, in a window smaller than the hint (a popup squeezed in a VM or a Remote Desktop
  // session), moved it back and forth until React gave up ("Maximum update depth exceeded") and the
  // popup went blank. Measuring once per showing and setting a translate cannot loop.
  useLayoutEffect(() => {
    const el = tip.current;
    if (!pos || !el) return;
    el.style.translate = '';
    const r = el.getBoundingClientRect();
    const m = 6;
    const a = anchor.current;
    const w = window.innerWidth;
    const h = window.innerHeight;
    // Wider than its button: start where the button starts (left half of the window) or end where
    // it ends (right half) — tidy in columns of cards — then keep it inside the window.
    let x = 0;
    if ((side === 'top' || side === 'bottom') && a && r.width > a.width + 1) {
      x = a.left + a.width / 2 < w / 2 ? a.left - r.left : a.right - r.right;
    }
    // Inside the window; when it cannot fit at all, its start (left / top) stays visible.
    if (r.right + x > w - m) x = w - m - r.right;
    if (r.left + x < m) x = m - r.left;
    let y = 0;
    if (r.bottom + y > h - m) y = h - m - r.bottom;
    if (r.top + y < m) y = m - r.top;
    if (x || y) el.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
  }, [pos, side]);

  if (!isValidElement(children)) return children;

  const show = (target: HTMLElement) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const r = target.getBoundingClientRect();
      anchor.current = r;
      const x = side === 'left' ? r.left - 8 : side === 'right' ? r.right + 8 : r.left + r.width / 2;
      const y = side === 'top' ? r.top - 8 : side === 'bottom' ? r.bottom + 8 : r.top + r.height / 2;
      setPos({ x, y });
    }, delay);
  };
  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    setPos(null);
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
            <div ref={tip} role="tooltip" id={id} className={`${styles.tooltip} ${styles[side]}`} style={{ left: pos.x, top: pos.y }}>
              {typeof content === 'string' ? formatKeys(content) : content}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
