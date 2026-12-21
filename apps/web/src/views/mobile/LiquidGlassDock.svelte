<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    applyRubberBand,
    clamp,
    computeClipInsets,
    computeInversePillPolygon,
    computeVelocityDeform,
    DEFORM_SPRING,
    DOCK_SPRING,
    isSpringSettled,
    resolveTabIndex,
    snapTabIndexFromLens,
    stepSpring,
    type SpringState,
  } from "./liquid-glass-physics.js";

  interface Props {
    activePath: string;
    onNavigate: (path: string) => void;
  }

  const { activePath, onNavigate }: Props = $props();

  const NAV_ITEMS = [
    { href: "/", label: "Send", icon: "send" },
    { href: "/devices", label: "Devices", icon: "devices" },
    { href: "/history", label: "History", icon: "history" },
    { href: "/settings", label: "Settings", icon: "settings" },
  ] as const;

  let trackEl = $state<HTMLDivElement | undefined>(undefined);
  let lensEl = $state<HTMLDivElement | undefined>(undefined);
  let layerAEl = $state<HTMLDivElement | undefined>(undefined);
  let layerBEl = $state<HTMLDivElement | undefined>(undefined);
  const tabButtons: Array<HTMLButtonElement | undefined> = [];

  let lensReady = $state(false);
  let lensVisible = $state(true);
  let isPressed = $state(false);
  let isDragging = $state(false);

  const activeIndex = $derived(NAV_ITEMS.findIndex((item) => item.href === activePath));

  // Physics simulation state (kept out of Svelte reactivity to run at 60fps with zero churn)
  let trackWidth = 0;
  let trackHeight = 54;
  let slotWidth = 0;
  let springX: SpringState = { value: 0, velocity: 0 };
  let springInflate: SpringState = { value: 0, velocity: 0 };
  let springStretchX: SpringState = { value: 1, velocity: 0 };
  let springSkew: SpringState = { value: 0, velocity: 0 };
  let springParallax: SpringState = { value: 0, velocity: 0 };

  let xTarget = 0;
  let inflateTarget = 0;
  let stretchTarget = 1;
  let skewTarget = 0;
  let parallaxTarget = 0;
  let currentOvershoot = 0;

  let rafId = 0;
  let lastRafTs = 0;
  let activePointerId: number | null = null;
  let startClientX = 0;
  let lastMoveClientX = 0;
  let lastMoveTs = 0;
  let smoothedVx = 0;
  let grabOffset = 0;
  let downTabIndex = 0;
  let lastCrossedIndex = -1;
  let suppressClickUntil = 0;
  let hasMounted = false;

  function prefersReducedMotion(): boolean {
    return typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function triggerHaptic(ms = 8): void {
    try {
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate(ms);
      }
    } catch {
      // Ignore platforms that disallow or do not implement Vibration API (e.g., iOS Safari)
    }
  }

  function applyFrameToDom(): void {
    if (!lensEl || !layerBEl || slotWidth <= 0 || trackWidth <= 0) return;

    const stretch = Math.max(1, springStretchX.value);
    const scaleX = (1 + springInflate.value * 0.18) * stretch;
    const scaleY = (1 + springInflate.value * 0.42) / Math.pow(stretch, 1.35);

    lensEl.style.width = `${slotWidth.toFixed(2)}px`;
    lensEl.style.transform = `translate3d(${springX.value.toFixed(2)}px, 0, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)}) skewX(${springSkew.value.toFixed(2)}deg)`;

    if (!lensVisible) {
      if (layerAEl) layerAEl.style.clipPath = "none";
      layerBEl.style.clipPath = "inset(0px 100% 0px 0px round 9999px)";
      layerBEl.style.setProperty("--lg-px", "0px");
      return;
    }

    const { leftPx, rightPx } = computeClipInsets(springX.value, slotWidth, scaleX, trackWidth);
    const innerScale = 1.13 + springInflate.value * 0.07;
    if (layerAEl) {
      layerAEl.style.clipPath = computeInversePillPolygon(leftPx, rightPx, trackWidth, trackHeight);
    }
    layerBEl.style.clipPath = `inset(0px ${rightPx.toFixed(2)}px 0px ${leftPx.toFixed(2)}px round 9999px)`;
    layerBEl.style.setProperty("--lg-px", `${springParallax.value.toFixed(2)}px`);
    layerBEl.style.setProperty("--lg-scale", innerScale.toFixed(4));
  }

  function stopLoop(): void {
    if (rafId !== 0 && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
    lastRafTs = 0;
  }

  function tickPhysics(now: number): void {
    if (lastRafTs === 0) lastRafTs = now;
    const dtSec = Math.min((now - lastRafTs) / 1000, 0.05);
    lastRafTs = now;

    if (isDragging) {
      // Responsive finger tracking with gentle catch-up when initiated off-pill
      springX = stepSpring(
        springX,
        xTarget,
        dtSec,
        { stiffness: 1050, damping: 52, mass: 1 },
        0.05,
      );
      if (now - lastMoveTs > 36) {
        stretchTarget = 1 + Math.min(Math.abs(currentOvershoot) * 0.005, 0.1);
        skewTarget = 0;
        parallaxTarget = 0;
      }
    } else {
      springX = stepSpring(springX, xTarget, dtSec, DOCK_SPRING, 0.05);
      stretchTarget = 1;
      skewTarget = 0;
      parallaxTarget = 0;
    }

    springInflate = stepSpring(springInflate, inflateTarget, dtSec, DEFORM_SPRING, 0.002);
    springStretchX = stepSpring(springStretchX, stretchTarget, dtSec, DEFORM_SPRING, 0.002);
    springSkew = stepSpring(springSkew, skewTarget, dtSec, DEFORM_SPRING, 0.01);
    springParallax = stepSpring(springParallax, parallaxTarget, dtSec, DEFORM_SPRING, 0.01);

    applyFrameToDom();

    const settled =
      !isPressed &&
      !isDragging &&
      isSpringSettled(springX, xTarget, 0.05) &&
      isSpringSettled(springInflate, inflateTarget, 0.002) &&
      isSpringSettled(springStretchX, 1, 0.002) &&
      isSpringSettled(springSkew, 0, 0.01) &&
      isSpringSettled(springParallax, 0, 0.01);

    if (settled) {
      rafId = 0;
      lastRafTs = 0;
      return;
    }

    rafId = requestAnimationFrame(tickPhysics);
  }

  function ensureLoop(): void {
    if (prefersReducedMotion()) {
      springX = { value: xTarget, velocity: 0 };
      springInflate = { value: 0, velocity: 0 };
      springStretchX = { value: 1, velocity: 0 };
      springSkew = { value: 0, velocity: 0 };
      springParallax = { value: 0, velocity: 0 };
      applyFrameToDom();
      return;
    }
    if (rafId === 0 && typeof requestAnimationFrame === "function") {
      lastRafTs = performance.now();
      rafId = requestAnimationFrame(tickPhysics);
    }
  }

  function measureTrack(snapImmediately: boolean): void {
    if (!trackEl) return;
    const width = trackEl.clientWidth;
    if (width <= 0) return;

    trackWidth = width;
    trackHeight = trackEl.clientHeight || 54;
    slotWidth = width / NAV_ITEMS.length;
    lensReady = true;

    const targetIdx = activeIndex;
    if (targetIdx >= 0) {
      lensVisible = true;
      xTarget = targetIdx * slotWidth;
      if (snapImmediately || !hasMounted || prefersReducedMotion()) {
        springX = { value: xTarget, velocity: 0 };
        applyFrameToDom();
      } else if (!isDragging && !isPressed) {
        ensureLoop();
      }
    } else if (!isDragging && !isPressed) {
      lensVisible = false;
      applyFrameToDom();
    }
  }

  function activateTab(index: number): void {
    const item = NAV_ITEMS[index];
    if (!item) return;
    if (activeIndex !== index) {
      onNavigate(item.href);
    }
  }

  function onPointerDown(ev: PointerEvent): void {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    if (!trackEl || activePointerId !== null) return;

    measureTrack(false);
    if (trackWidth <= 0 || slotWidth <= 0) return;

    const rect = trackEl.getBoundingClientRect();
    const relX = ev.clientX - rect.left;

    try {
      trackEl.setPointerCapture?.(ev.pointerId);
    } catch {
      // Ignore synthetic events where pointerId cannot be captured
    }

    activePointerId = ev.pointerId;
    startClientX = ev.clientX;
    lastMoveClientX = ev.clientX;
    lastMoveTs = performance.now();
    downTabIndex = resolveTabIndex(relX, trackWidth, NAV_ITEMS.length);
    lastCrossedIndex = activeIndex >= 0 ? activeIndex : downTabIndex;

    if (!lensVisible) {
      lensVisible = true;
      springX = { value: downTabIndex * slotWidth, velocity: 0 };
      xTarget = springX.value;
    }

    const insideCurrentLens =
      relX >= springX.value && relX <= springX.value + slotWidth;
    grabOffset = insideCurrentLens ? relX - springX.value : slotWidth / 2;

    if (!insideCurrentLens) {
      xTarget = clamp(relX - slotWidth / 2, 0, Math.max(0, trackWidth - slotWidth));
    }

    isPressed = true;
    isDragging = false;
    currentOvershoot = 0;
    smoothedVx = 0;
    inflateTarget = prefersReducedMotion() ? 0 : 1;
    stretchTarget = 1;
    skewTarget = 0;
    parallaxTarget = 0;
    ensureLoop();
  }

  function onPointerMove(ev: PointerEvent): void {
    if (ev.pointerId !== activePointerId || !isPressed || !trackEl) return;
    if (trackWidth <= 0 || slotWidth <= 0) return;

    const dxFromStart = ev.clientX - startClientX;
    if (!isDragging && Math.abs(dxFromStart) >= 6) {
      isDragging = true;
      if (downTabIndex !== activeIndex) {
        grabOffset = slotWidth / 2;
      }
    }

    if (!isDragging) return;

    const rect = trackEl.getBoundingClientRect();
    const relX = ev.clientX - rect.left;
    const maxX = Math.max(0, trackWidth - slotWidth);
    const { x: dampedX, overshoot } = applyRubberBand(relX - grabOffset, 0, maxX);
    currentOvershoot = overshoot;
    xTarget = dampedX;

    const now = performance.now();
    const dx = ev.clientX - lastMoveClientX;
    const dt = Math.max(now - lastMoveTs, 4);
    lastMoveClientX = ev.clientX;
    lastMoveTs = now;

    // Exponentially smooth velocity across 60Hz/120Hz frames for responsive squash/stretch
    const instVx = clamp(dx / dt, -3.5, 3.5);
    smoothedVx = smoothedVx * 0.45 + instVx * 0.55;

    if (!prefersReducedMotion()) {
      const deform = computeVelocityDeform(smoothedVx * 16, 16, overshoot);
      stretchTarget = deform.stretchX;
      skewTarget = deform.skewXDeg;
      parallaxTarget = deform.parallaxX;
      ensureLoop();
    } else {
      springX = { value: dampedX, velocity: 0 };
      applyFrameToDom();
    }

    const crossedIdx = snapTabIndexFromLens(dampedX, slotWidth, NAV_ITEMS.length);
    if (crossedIdx !== lastCrossedIndex) {
      lastCrossedIndex = crossedIdx;
      triggerHaptic(8);
    }
  }

  function finishPointerInteraction(ev: PointerEvent, cancelled: boolean): void {
    if (ev.pointerId !== activePointerId || !trackEl) return;

    try {
      if (trackEl.hasPointerCapture?.(ev.pointerId)) {
        trackEl.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Ignore if capture already released
    }

    const wasDragging = isDragging;
    const moved = Math.abs(ev.clientX - startClientX);
    activePointerId = null;
    isPressed = false;
    isDragging = false;
    currentOvershoot = 0;
    inflateTarget = 0;
    stretchTarget = 1;
    skewTarget = 0;
    parallaxTarget = 0;

    if (cancelled) {
      if (activeIndex >= 0) {
        xTarget = activeIndex * slotWidth;
      } else {
        lensVisible = false;
      }
      ensureLoop();
      return;
    }

    const targetIdx =
      wasDragging || moved >= 6
        ? snapTabIndexFromLens(springX.value, slotWidth, NAV_ITEMS.length)
        : downTabIndex;

    suppressClickUntil = performance.now() + 90;
    lensVisible = true;
    xTarget = targetIdx * slotWidth;
    triggerHaptic(8);
    activateTab(targetIdx);
    ensureLoop();
  }

  function handleButtonClick(index: number): void {
    if (performance.now() <= suppressClickUntil) return;
    triggerHaptic(8);
    activateTab(index);
  }

  function handleKeyDown(ev: KeyboardEvent, index: number): void {
    let nextIdx: number | null = null;
    if (ev.key === "ArrowRight") {
      nextIdx = (index + 1) % NAV_ITEMS.length;
    } else if (ev.key === "ArrowLeft") {
      nextIdx = (index - 1 + NAV_ITEMS.length) % NAV_ITEMS.length;
    } else if (ev.key === "Home") {
      nextIdx = 0;
    } else if (ev.key === "End") {
      nextIdx = NAV_ITEMS.length - 1;
    }
    if (nextIdx === null) return;
    ev.preventDefault();
    tabButtons[nextIdx]?.focus();
    activateTab(nextIdx);
  }

  $effect(() => {
    void activeIndex;
    if (!hasMounted) return;
    measureTrack(false);
  });

  onMount(() => {
    hasMounted = true;
    measureTrack(true);
    if (!trackEl || typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(() => {
      measureTrack(!isDragging && !isPressed);
    });
    obs.observe(trackEl);
    return () => obs.disconnect();
  });

  onDestroy(() => {
    stopLoop();
  });
</script>

{#snippet tabIcon(icon: (typeof NAV_ITEMS)[number]["icon"], isRefractLayer: boolean)}
  {#if icon === "send"}
    <svg
      class={isRefractLayer ? "mb-lg-icon mb-lg-icon-b" : "mb-lg-icon"}
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M22 2 11 13" />
      <path d="m22 2-7 20-4-9-9-4Z" />
    </svg>
  {:else if icon === "devices"}
    <svg
      class={isRefractLayer ? "mb-lg-icon mb-lg-icon-b" : "mb-lg-icon"}
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </svg>
  {:else if icon === "history"}
    <svg
      class={isRefractLayer ? "mb-lg-icon mb-lg-icon-b" : "mb-lg-icon"}
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15 15" />
    </svg>
  {:else}
    <svg
      class={isRefractLayer ? "mb-lg-icon mb-lg-icon-b" : "mb-lg-icon"}
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  {/if}
{/snippet}

<nav
  class="mb-lg-dock"
  aria-label="Mobile navigation"
  data-inflated={isPressed ? "true" : "false"}
  data-dragging={isDragging ? "true" : "false"}
>
  <svg class="mb-lg-svg-defs" aria-hidden="true" focusable="false">
    <defs>
      <filter id="se-liquid-refract" x="-15%" y="-15%" width="130%" height="130%">
        <feGaussianBlur in="SourceAlpha" stdDeviation="1.4" result="blur" />
        <feSpecularLighting
          in="blur"
          surfaceScale="2.5"
          specularConstant="0.85"
          specularExponent="18"
          lighting-color="#ffffff"
          result="spec"
        >
          <fePointLight x="60" y="-40" z="120" />
        </feSpecularLighting>
        <feComposite in="spec" in2="SourceAlpha" operator="in" result="specMask" />
        <feTurbulence type="fractalNoise" baseFrequency="0.025" numOctaves="1" seed="3" result="noise" />
        <feDisplacementMap
          in="SourceGraphic"
          in2="noise"
          scale="2.5"
          xChannelSelector="R"
          yChannelSelector="G"
          result="displaced"
        />
        <feMerge>
          <feMergeNode in="displaced" />
          <feMergeNode in="specMask" />
        </feMerge>
      </filter>
    </defs>
  </svg>

  <div class="mb-lg-backdrop" aria-hidden="true"></div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={trackEl}
    class="mb-lg-track"
    data-ready={lensReady ? "true" : "false"}
    onpointerdown={onPointerDown}
    onpointermove={onPointerMove}
    onpointerup={(ev) => finishPointerInteraction(ev, false)}
    onpointercancel={(ev) => finishPointerInteraction(ev, true)}
  >
    <div
      bind:this={lensEl}
      class="mb-lg-lens"
      aria-hidden="true"
      data-ready={lensReady ? "true" : "false"}
      data-visible={lensVisible ? "true" : "false"}
      data-inflated={isPressed ? "true" : "false"}
    >
      <span class="mb-lg-lens-sheen" aria-hidden="true"></span>
      <span class="mb-lg-lens-rim" aria-hidden="true"></span>
    </div>

    <div bind:this={layerAEl} class="mb-lg-layer-a" role="presentation">
      {#each NAV_ITEMS as item, i (item.href)}
        <button
          type="button"
          bind:this={tabButtons[i]}
          class="mb-lg-tab"
          aria-label={item.label}
          aria-current={activeIndex === i ? "page" : undefined}
          onkeydown={(ev) => handleKeyDown(ev, i)}
          onclick={() => handleButtonClick(i)}
        >
          <span class="mb-lg-tab-inner">
            {@render tabIcon(item.icon, false)}
            <span class="mb-lg-label" aria-hidden="true">{item.label}</span>
          </span>
        </button>
      {/each}
    </div>

    <div bind:this={layerBEl} class="mb-lg-layer-b" aria-hidden="true">
      {#each NAV_ITEMS as item (item.href)}
        <div class="mb-lg-tab mb-lg-tab-b">
          <span class="mb-lg-tab-inner">
            {@render tabIcon(item.icon, true)}
            <span class="mb-lg-label">{item.label}</span>
          </span>
        </div>
      {/each}
    </div>
  </div>
</nav>

