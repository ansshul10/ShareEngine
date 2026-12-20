import { describe, expect, it } from "vitest";
import { CreditWindow, DEFAULT_CREDIT_WINDOW_BLOCKS } from "./credit-window.js";

describe("CreditWindow", () => {
  it("enforces credit cap and wakes waiting senders on grant", async () => {
    const win = new CreditWindow(2, DEFAULT_CREDIT_WINDOW_BLOCKS);
    expect(win.current).toBe(2);
    expect(win.tryConsume(1)).toBe(true);
    expect(win.tryConsume(1)).toBe(true);
    expect(win.tryConsume(1)).toBe(false);

    let acquired = false;
    const waitPromise = win.acquire(1).then((ok) => {
      acquired = ok;
      return ok;
    });

    await Promise.resolve();
    expect(acquired).toBe(false);

    win.grant(1);
    expect(await waitPromise).toBe(true);
    expect(win.current).toBe(0);
  });

  it("caps credit grants at maxWindow and releases waiters on close", async () => {
    const win = new CreditWindow(0, 16);
    expect(win.grant(30)).toBe(16);
    win.close();
    expect(await win.acquire(1)).toBe(false);
  });
});

