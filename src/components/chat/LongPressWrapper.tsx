"use client";

import { useEffect, useRef, type CSSProperties, type PointerEvent, type ReactNode } from "react";

export interface MessageAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface LongPressWrapperProps {
  onLongPress: (rect: MessageAnchorRect) => void;
  children: ReactNode;
  className?: string;
}

const LONG_PRESS_MS = 500;
const MOVE_CANCEL_PX = 10;

export function LongPressWrapper({ onLongPress, children, className = "" }: LongPressWrapperProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const resetTimerRef = useRef<number | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  const cancel = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startRef.current = null;
  };

  const trigger = () => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    onLongPress({
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    });
  };

  const scheduleSuppressReset = () => {
    if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    resetTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      resetTimerRef.current = null;
    }, 400);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // Desktop uses right-click / the context menu; long-press is for touch (iOS PWA).
    if (event.pointerType === "mouse") return;
    suppressClickRef.current = false;
    cancel();
    startRef.current = { x: event.clientX, y: event.clientY };
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      suppressClickRef.current = true;
      trigger();
    }, LONG_PRESS_MS);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!startRef.current) return;
    const dx = event.clientX - startRef.current.x;
    const dy = event.clientY - startRef.current.y;
    if (Math.hypot(dx, dy) > MOVE_CANCEL_PX) cancel();
  };

  return (
    <div
      ref={containerRef}
      className={`no-callout ${className}`}
      style={{ WebkitTouchCallout: "none" } as CSSProperties}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={() => {
        cancel();
        scheduleSuppressReset();
      }}
      onPointerCancel={() => {
        cancel();
        suppressClickRef.current = false;
      }}
      onPointerLeave={cancel}
      onClickCapture={(event) => {
        if (!suppressClickRef.current) return;
        suppressClickRef.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        cancel();
        trigger();
      }}
    >
      {children}
    </div>
  );
}
