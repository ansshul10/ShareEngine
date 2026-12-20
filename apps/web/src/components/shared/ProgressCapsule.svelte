<script lang="ts">
  interface Props {
    value: number;
    max: number;
    label: string;
  }

  const { value, max, label }: Props = $props();
  const pct = $derived(max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0);
</script>

<div style="display:flex;flex-direction:column;gap:8px;width:100%;">
  <div style="display:flex;justify-content:space-between;font-size:14px;font-weight:500;">
    <span>{label}</span>
    <span class="tabular">{pct.toFixed(0)}%</span>
  </div>
  <div
    class="se-progress-track"
    role="progressbar"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={Math.round(pct)}
  >
    <div class="se-progress-fill" style="width:{pct.toFixed(1)}%;"></div>
  </div>
</div>

