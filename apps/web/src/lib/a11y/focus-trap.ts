export interface FocusTrapOptions {
  onEscape?: () => void;
}

let activeModalLockCount = 0;
let prevHtmlOverflow = "";
let prevBodyOverflow = "";
let prevBodyOverscroll = "";

function lockBackgroundScroll(): void {
  if (typeof document === "undefined") return;
  if (activeModalLockCount === 0) {
    prevHtmlOverflow = document.documentElement.style.overflow;
    prevBodyOverflow = document.body.style.overflow;
    prevBodyOverscroll = document.body.style.overscrollBehavior;
    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";
    document.body.style.overscrollBehavior = "none";
  }
  activeModalLockCount += 1;
}

function unlockBackgroundScroll(): void {
  if (typeof document === "undefined") return;
  activeModalLockCount = Math.max(0, activeModalLockCount - 1);
  if (activeModalLockCount === 0) {
    document.documentElement.style.overflow = prevHtmlOverflow;
    document.body.style.overflow = prevBodyOverflow;
    document.body.style.overscrollBehavior = prevBodyOverscroll;
  }
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement,
  );
}

/**
 * Svelte 5 attachment implementing a WCAG 2.2 AA accessible dialog focus trap:
 * - Captures previously focused trigger element
 * - Moves focus into the dialog/sheet cleanly on mount
 * - Traps Tab / Shift+Tab inside container bounds
 * - Invokes `onEscape` when Escape is pressed
 * - Restores focus cleanly to the opener when closed
 */
export function attachFocusTrap(options: FocusTrapOptions = {}): (node: HTMLElement) => () => void {
  return (node: HTMLElement) => {
    const previousFocus = document.activeElement as HTMLElement | null;
    lockBackgroundScroll();

    queueMicrotask(() => {
      const items = getFocusableElements(node);
      const target = items[0] ?? node;
      if (!node.hasAttribute("tabindex")) {
        node.setAttribute("tabindex", "-1");
      }
      target.focus({ preventScroll: true });
    });

    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        options.onEscape?.();
        return;
      }
      if (ev.key !== "Tab") return;

      const items = getFocusableElements(node);
      if (items.length === 0) {
        ev.preventDefault();
        node.focus({ preventScroll: true });
        return;
      }

      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement as HTMLElement | null;

      if (ev.shiftKey) {
        if (!active || active === first || !node.contains(active)) {
          ev.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!active || active === last || !node.contains(active)) {
        ev.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      unlockBackgroundScroll();
      document.removeEventListener("keydown", handleKeyDown, true);
      if (previousFocus && typeof previousFocus.focus === "function" && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  };
}
