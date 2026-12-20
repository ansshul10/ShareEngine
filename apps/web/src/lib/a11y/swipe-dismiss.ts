export interface SwipeDismissOptions {
  onDismiss: () => void;
  thresholdPx?: number;
}

const INTERACTIVE_SELECTOR = "button, input, textarea, select, a, label";

/**
 * Svelte 5 attachment allowing vertical swipe-down dismissal on mobile bottom sheets.
 * Respects inner scrolling (only engages when scrolled to top or dragging from `.mb-sheet-handle`).
 */
export function attachSwipeDismiss(
  options: SwipeDismissOptions,
): (node: HTMLElement) => () => void {
  return (node: HTMLElement) => {
    let tracking = false;
    let dragging = false;
    let startY = 0;
    let currentDy = 0;
    let resetTimer: number | undefined;
    let dismissTimer: number | undefined;

    const clearAnim = () => {
      node.style.transition = "";
      node.style.transform = "";
    };

    const onPointerDown = (ev: PointerEvent) => {
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      const fromHandle = Boolean(target?.closest(".mb-sheet-handle"));
      if (!fromHandle && target?.closest(INTERACTIVE_SELECTOR)) return;
      if (!fromHandle && node.scrollTop > 2) return;

      if (resetTimer !== undefined) window.clearTimeout(resetTimer);
      tracking = true;
      dragging = false;
      startY = ev.clientY;
      currentDy = 0;
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!tracking) return;
      const dy = ev.clientY - startY;
      if (!dragging) {
        if (dy < -6) {
          // User is scrolling upward through modal content; cancel sheet drag
          tracking = false;
          return;
        }
        if (dy > 8) {
          dragging = true;
          node.style.transition = "none";
          node.setPointerCapture?.(ev.pointerId);
        }
      }
      if (dragging) {
        currentDy = Math.max(0, dy);
        node.style.transform = `translate3d(0, ${currentDy}px, 0)`;
      }
    };

    const onTouchMove = (ev: TouchEvent) => {
      if (dragging && ev.cancelable) {
        ev.preventDefault();
      }
    };

    const onPointerEnd = (ev: PointerEvent) => {
      if (!tracking) return;
      tracking = false;
      if (node.hasPointerCapture?.(ev.pointerId)) {
        node.releasePointerCapture(ev.pointerId);
      }
      if (!dragging) return;
      dragging = false;

      const threshold =
        options.thresholdPx ?? Math.min(120, Math.max(76, node.clientHeight * 0.24));
      if (ev.type === "pointerup" && currentDy >= threshold) {
        node.style.transition = "transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)";
        node.style.transform = "translate3d(0, 100%, 0)";
        dismissTimer = window.setTimeout(() => {
          clearAnim();
          options.onDismiss();
        }, 160);
      } else {
        node.style.transition = "transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)";
        node.style.transform = "translate3d(0, 0, 0)";
        resetTimer = window.setTimeout(clearAnim, 220);
      }
    };

    node.addEventListener("pointerdown", onPointerDown);
    node.addEventListener("pointermove", onPointerMove);
    node.addEventListener("touchmove", onTouchMove, { passive: false });
    node.addEventListener("pointerup", onPointerEnd);
    node.addEventListener("pointercancel", onPointerEnd);

    return () => {
      if (resetTimer !== undefined) window.clearTimeout(resetTimer);
      if (dismissTimer !== undefined) window.clearTimeout(dismissTimer);
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("pointerup", onPointerEnd);
      node.removeEventListener("pointercancel", onPointerEnd);
      clearAnim();
    };
  };
}

