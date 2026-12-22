/**
 * Strictly verified loopback measurements sourced exclusively from `/bench/results/`
 * (`REPORT.md`, `turbo-loopback.json`, `signal-loadtest.json`).
 * Zero unmeasured speed claims may appear in UI copy (`docs/SPEC.md` Section 0 / 14).
 */
export const MEASURED_BENCHMARKS = {
  environmentLabel: "Windows 10.0.26300 x64 · i5-11400H (12 logical CPUs) · Chromium 159",
  webrtcLoopbackSinglePcMbPerS: 9.6,
  webrtcLoopbackPeakMbPerS: 32.0,
  webrtcLoopbackSustainedMbPerS: 27.0,
  opfs64KibOooMbPerS: 231.0,
  opfs4MibOooMbPerS: 718.0,
  opfs4MibSeqMbPerS: 656.9,
  fileSliceBlake34MibMbPerS: 600.1,
  quicLoopbackRawMbPerS: 274.4,
  multiTcpLoopbackRawMbPerS: 6700.9,
  multiTcpLoopbackHashedMbPerS: 3057.2,
  turboAgentRawMbPerS: 6180.8,
  turboAgentDiskBlake3MbPerS: 731.4,
  oneSidedUploadMbPerS: 331.8,
  oneSidedDownloadMbPerS: 441.7,
  signalConcurrentSockets: 5000,
  signalRelayedMessages: 10000,
  signalP50ConnectMs: 19.1,
  lanStatusLabel: "Measured live (two-device hardware LAN run pending via pnpm bench:lan)",
} as const;

