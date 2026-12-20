<script lang="ts">
  interface Props {
    url: string;
    sizePx?: number;
  }

  const { url, sizePx = 156 }: Props = $props();
  let qrData = $state<{ size: number; path: string } | null>(null);

  $effect(() => {
    let active = true;
    const targetUrl = url;
    void import("$lib/engine/qr.js").then((mod) => {
      if (active) {
        qrData = mod.renderQrSvgData(targetUrl);
      }
    });
    return () => {
      active = false;
    };
  });
</script>

{#if qrData}
  <svg
    width={sizePx}
    height={sizePx}
    viewBox="-2 -2 {qrData.size + 4} {qrData.size + 4}"
    role="img"
    aria-label="QR code to open this room on another device"
  >
    <rect x="-2" y="-2" width={qrData.size + 4} height={qrData.size + 4} fill="#F5F4EB" />
    <path d={qrData.path} fill="#111111" />
  </svg>
{:else}
  <div
    class="se-qr-placeholder"
    style:width={`${sizePx}px`}
    style:height={`${sizePx}px`}
  >
    Generating QR…
  </div>
{/if}
