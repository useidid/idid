import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface MacSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  icon?: ReactNode;
}

export interface MacSelectProps {
  value: string;
  options: readonly MacSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  title?: string;
  className?: string;
  style?: CSSProperties;
  menuMinWidth?: number;
  align?: 'left' | 'right';
}

interface MenuCoords {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

export function MacSelect({
  value,
  options,
  onChange,
  disabled = false,
  placeholder,
  ariaLabel,
  title,
  className = '',
  style,
  menuMinWidth,
  align = 'left',
}: MacSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedOption = options.find((o) => o.value === value) ?? null;
  const displayLabel = selectedOption?.label ?? placeholder ?? value;

  const findNextEnabled = (start: number, delta: 1 | -1): number => {
    if (options.length === 0) return -1;
    let idx = start;
    for (let step = 0; step < options.length; step += 1) {
      idx = (idx + delta + options.length) % options.length;
      if (!options[idx]?.disabled) return idx;
    }
    return -1;
  };

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const gap = 5;
    const spaceBelow = window.innerHeight - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const estHeight = Math.min(280, options.length * 32 + 12);
    const openUp = spaceBelow < estHeight && spaceAbove > spaceBelow;
    const maxHeight = Math.max(108, Math.min(280, openUp ? spaceAbove : spaceBelow));
    const desiredWidth = Math.max(rect.width, menuMinWidth ?? 132);
    const width = Math.min(Math.max(desiredWidth, rect.width), Math.min(380, window.innerWidth - margin * 2));

    let left = align === 'right' ? rect.right - width : rect.left;
    if (left + width > window.innerWidth - margin) left = window.innerWidth - margin - width;
    if (left < margin) left = margin;

    setCoords({
      ...(openUp ? { bottom: window.innerHeight - rect.top + gap } : { top: rect.bottom + gap }),
      left,
      width,
      maxHeight,
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const selectedIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setActiveIdx(selectedIdx >= 0 ? selectedIdx : findNextEnabled(-1, 1));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => findNextEnabled(prev, 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => findNextEnabled(prev < 0 ? 0 : prev, -1));
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx(findNextEnabled(-1, 1));
      } else if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx(findNextEnabled(options.length, -1));
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        if (activeIdx >= 0) {
          const opt = options[activeIdx];
          if (opt && !opt.disabled) {
            onChange(opt.value);
            setOpen(false);
            triggerRef.current?.focus();
          }
        }
      } else if (e.key === 'Tab') {
        setOpen(false);
      }
    };
    const onScrollOrResize = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      updatePosition();
    };

    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeIdx, options, onChange]);

  useEffect(() => {
    if (!open || activeIdx < 0 || !menuRef.current) return;
    const item = menuRef.current.querySelector<HTMLElement>(`[data-opt-idx="${activeIdx}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIdx]);

  const portalHost =
    (triggerRef.current?.closest('.mac-shell') as HTMLElement | null) ??
    (typeof document !== 'undefined' ? document.body : null);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title ?? displayLabel}
        disabled={disabled}
        className={`mac-select-trigger ${open ? 'open' : ''} ${className}`.trim()}
        style={style}
        onClick={() => {
          if (disabled) return;
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (disabled || open) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="mac-select-label">
          {selectedOption?.icon && <span className="mac-select-icon">{selectedOption.icon}</span>}
          <span className="truncate">{displayLabel}</span>
        </span>
        <ChevronDown size={13} strokeWidth={1.7} className="mac-select-chev" />
      </button>

      {open &&
        coords &&
        portalHost &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            className="mac-select-menu thin-scroll"
            style={{
              top: coords.top,
              bottom: coords.bottom,
              left: coords.left,
              width: coords.width,
              maxHeight: coords.maxHeight,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isActive = idx === activeIdx;
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-opt-idx={idx}
                  disabled={opt.disabled}
                  className={`mac-select-opt ${isSelected ? 'selected' : ''} ${isActive ? 'active' : ''}`}
                  onMouseEnter={() => !opt.disabled && setActiveIdx(idx)}
                  onClick={() => {
                    if (opt.disabled) return;
                    onChange(opt.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  <span className="mac-select-opt-main">
                    {opt.icon && <span className="mac-select-icon">{opt.icon}</span>}
                    <span className="truncate">{opt.label}</span>
                  </span>
                  {isSelected && (
                    <Check size={13} strokeWidth={2.2} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                  )}
                </button>
              );
            })}
          </div>,
          portalHost,
        )}
    </>
  );
}
