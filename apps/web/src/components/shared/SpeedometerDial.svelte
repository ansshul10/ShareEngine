<script lang="ts">
  interface Props {
    speedBytesPerSec: number | null;
    best1sBps: number | null;
    linkEfficiencyPct: number | null;
    speedText: string | null;
    compact?: boolean;
  }

  const {
    speedBytesPerSec,
    best1sBps,
    linkEfficiencyPct,
    speedText,
    compact = false,
  }: Props = $props();

  const ratio = $derived.by(() => {
    if (!speedBytesPerSec || speedBytesPerSec <= 0) return 0;
    if (linkEfficiencyPct !== null && Number.isFinite(linkEfficiencyPct)) {
      return Math.max(0.04, Math.min(1, linkEfficiencyPct / 100));
    }
    const peak = Math.max(best1sBps ?? 0, speedBytesPerSec);
    return peak > 0 ? Math.max(0.08, Math.min(1, speedBytesPerSec / peak)) : 0;
  });

  const activePct = $derived(Math.round(ratio * 1000) / 10);
  const needleAngle = $derived(Math.round((ratio * 230 - 115) * 10) / 10);
  const isLive = $derived(Boolean(speedBytesPerSec && speedBytesPerSec > 0));
  const ticks = [-115, -92, -69, -46, -23, 0, 23, 46, 69, 92, 115] as const;
</script>

<svg
  class={compact ? "se-speedo se-speedo-compact" : "se-speedo"}
  viewBox={compact ? "14 6 192 132" : "10 6 200 144"}
  role="img"
  aria-label={isLive && speedText
    ? `Live transfer speedometer: ${speedText}`
    : "Live transfer speedometer waiting for transfer"}
>
  <path
    d="M 39.31 130.96 A 78 78 0 1 1 180.69 130.96"
    pathLength="100"
    class="se-speedo-track"
  />
  <path
    d="M 53.81 124.20 A 62 62 0 1 1 166.19 124.20"
    class="se-speedo-subring"
  />

  {#each ticks as deg, idx (deg)}
    <g transform={`rotate(${deg} 110 98)`}>
      <line
        x1="110"
        y1="20"
        x2="110"
        y2={idx % 2 === 0 ? "29" : "25"}
        class={isLive && deg <= needleAngle ? "se-speedo-tick se-speedo-tick-on" : "se-speedo-tick"}
      />
    </g>
  {/each}

  <path
    d="M 39.31 130.96 A 78 78 0 1 1 180.69 130.96"
    pathLength="100"
    stroke-dasharray={`${activePct} 100`}
    class="se-speedo-fill"
    data-live={isLive ? "true" : "false"}
  />

  <g class="se-speedo-needle" transform={`rotate(${needleAngle} 110 98)`}>
    <polygon points="110,33 106.5,98 113.5,98" class="se-speedo-needle-body" />
  </g>
  <circle cx="110" cy="98" r="7" class="se-speedo-hub" />
  <circle cx="110" cy="98" r="3" class="se-speedo-hub-dot" />

  {#if !compact}
    <text x="110" y="124" text-anchor="middle" class="se-speedo-val tabular">
      {isLive && speedText ? speedText : "LIVE"}
    </text>
    <text x="110" y="139" text-anchor="middle" class="se-speedo-sub">
      {isLive
        ? linkEfficiencyPct !== null
          ? `${linkEfficiencyPct}% link efficiency`
          : "Measuring link peak"
        : "Measured live"}
    </text>
  {/if}
</svg>

