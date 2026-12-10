import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	createRandomFixture,
	findBackendBinary,
	getFreePort,
	safeRmSync,
	spawnManagedProcess,
	waitForHttpReady
} from './process-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(FRONTEND_DIR, '..');

const FIXTURE_BYTES = 500 * 1024 * 1024; // 500 MiB incompressible test payload
const POLL_INTERVAL_MS = 50;
const SUITE_TIMEOUT_MS = 240_000;
const PEER_SETTLE_TIMEOUT_MS = 15_000;
const SHA_64_HEX_RE = /^[0-9a-f]{64}$/i;

const CHROME_LAUNCH_ARGS = [
	'--disable-features=WebRtcHideLocalIpsWithMdns',
	'--disable-background-timer-throttling',
	'--disable-renderer-backgrounding',
	'--disable-backgrounding-occluded-windows',
	'--disable-ipc-flooding-protection',
	'--no-first-run',
	'--no-default-browser-check'
];

const SUITES = [
	{
		id: 'local-lan',
		label: 'LOCAL LAN',
		expectedRoute: 'LOCAL LAN',
		stealth: false,
		senderQuery: '',
		rewriteRxUrl: (url) => url,
		assertSuite: (res) => {
			const failures = [];
			if (!res.senderIsolated || !res.receiverIsolated) {
				failures.push('Expected crossOriginIsolated === true on both peers');
			}
			if (res.rxRoute !== 'LOCAL LAN') {
				failures.push(`Expected RX route LOCAL LAN, got ${res.rxRoute}`);
			}
			if (res.txRoute !== 'LOCAL LAN') {
				failures.push(`Expected TX route LOCAL LAN, got ${res.txRoute}`);
			}
			if (!res.txDtlsNative || !res.rxDtlsNative) {
				failures.push(
					`Expected DTLS-NATIVE active (tx=${res.txDtlsNative}, rx=${res.rxDtlsNative})`
				);
			}
			if (res.txAllocMode !== 'SAB RING' || res.rxAllocMode !== 'SAB RING') {
				failures.push(
					`Expected SAB RING on both peers (tx=${res.txAllocMode}, rx=${res.rxAllocMode})`
				);
			}
			if (res.rxHashMode !== 'IN-FLIGHT 0MS') {
				failures.push(`Expected IN-FLIGHT 0MS receiver BLAKE3, got ${res.rxHashMode}`);
			}
			if (res.spilledCount > 0) {
				failures.push(`Expected spills === 0 on LOCAL LAN, got ${res.spilledCount}`);
			}
			if (res.maxTxStallMs >= 100) {
				failures.push(`Expected maxTxStall < 100ms on LOCAL LAN, got ${res.maxTxStallMs}ms`);
			}
			const wireSaturated = res.wallAvgMBps >= 100 || (res.peakMBps >= 35 && res.maxTxStallMs < 100);
			if (!wireSaturated) {
				failures.push(
					`Expected sustained >= 100 MB/s (or wire-saturated >= 35 MB/s peak with < 100ms stall), got ${res.wallAvgMBps.toFixed(1)} MB/s avg / ${res.peakMBps.toFixed(1)} MB/s peak`
				);
			}
			if (res.tx100RxPct < 95) {
				failures.push(`Expected TX100->RX >= 95%, got ${res.tx100RxPct.toFixed(1)}%`);
			}
			if (res.maxDesyncPct >= 10) {
				failures.push(`Expected max TX/RX desync < 10%, got ${res.maxDesyncPct.toFixed(1)}%`);
			}
			return failures;
		}
	},
	{
		id: 'p2p-direct',
		label: 'P2P DIRECT',
		expectedRoute: 'P2P DIRECT',
		stealth: false,
		senderQuery: '?benchRoute=p2p',
		rewriteRxUrl: (rawUrl) => {
			const u = new URL(rawUrl);
			u.searchParams.set('benchRoute', 'p2p');
			return u.toString();
		},
		assertSuite: (res) => {
			const failures = [];
			if (!res.senderIsolated || !res.receiverIsolated) {
				failures.push('Expected crossOriginIsolated === true on both peers');
			}
			if (res.rxRoute !== 'P2P DIRECT' || res.txRoute !== 'P2P DIRECT') {
				failures.push(`Expected P2P DIRECT on both peers (tx=${res.txRoute}, rx=${res.rxRoute})`);
			}
			if (res.txDtlsNative || res.rxDtlsNative) {
				failures.push('Expected DTLS-Native inactive on P2P DIRECT AES-GCM 256 path');
			}
			if (res.rxActiveMode !== 'AES-GCM 256') {
				failures.push(`Expected AES-GCM 256 activeMode on P2P DIRECT, got ${res.rxActiveMode}`);
			}
			return failures;
		}
	},
	{
		id: 'stealth-relay',
		label: 'STEALTH RELAY',
		expectedRoute: 'STEALTH RELAY',
		stealth: true,
		senderQuery: '',
		rewriteRxUrl: (url) => url,
		assertSuite: (res) => {
			const failures = [];
			if (!res.senderIsolated || !res.receiverIsolated) {
				failures.push('Expected crossOriginIsolated === true on both peers');
			}
			if (res.rxRoute !== 'STEALTH RELAY' || res.txRoute !== 'STEALTH RELAY') {
				failures.push(
					`Expected STEALTH RELAY on both peers (tx=${res.txRoute}, rx=${res.rxRoute})`
				);
			}
			if (res.rxActiveMode !== 'AES-GCM 256') {
				failures.push(`Expected AES-GCM 256 on STEALTH RELAY, got ${res.rxActiveMode}`);
			}
			return failures;
		}
	}
];

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function resolveChromeLaunchOptions(userDataDir) {
	const explicitPath = process.env.CHROME_PATH;
	const opts = {
		headless: true,
		acceptDownloads: true,
		viewport: { width: 1280, height: 900 },
		args: CHROME_LAUNCH_ARGS
	};
	if (explicitPath && fs.existsSync(explicitPath)) {
		return { ...opts, executablePath: explicitPath };
	}
	return { ...opts, channel: 'chrome' };
}

function attachPageMonitors(page, tag, errorBucket) {
	page.on('pageerror', (err) => {
		errorBucket.push(`[${tag} pageerror] ${err?.message ?? String(err)}`);
	});
	page.on('console', (msg) => {
		if (msg.type() === 'error') {
			errorBucket.push(`[${tag} console.error] ${msg.text()}`);
		}
	});
}

async function readMetricsAndHeap(page) {
	return page.evaluate(() => {
		const snap = window.__SHAREENGINE_METRICS__ ? window.__SHAREENGINE_METRICS__() : null;
		const mem = performance && 'memory' in performance ? performance.memory : null;
		const heapMB = mem && typeof mem.usedJSHeapSize === 'number'
			? Math.round((mem.usedJSHeapSize / (1024 * 1024)) * 10) / 10
			: null;
		return { snap, heapMB };
	});
}

async function waitForMetricsReady(page, roleLabel) {
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const { snap } = await readMetricsAndHeap(page);
		if (snap) return snap;
		await sleep(100);
	}
	throw new Error(`Timed out waiting for window.__SHAREENGINE_METRICS__ on ${roleLabel}`);
}

async function waitForPageHydrated(page, roleLabel) {
	await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
	const snap = await waitForMetricsReady(page, roleLabel);
	await page.evaluate(
		() =>
			new Promise((resolve) => {
				requestAnimationFrame(() => requestAnimationFrame(resolve));
			})
	);
	return snap;
}

async function warmUpViteServer({ baseUrl, benchRoot }) {
	const warmDir = fs.mkdtempSync(path.join(benchRoot, 'warmup-'));
	let ctx = null;
	try {
		ctx = await chromium.launchPersistentContext(warmDir, resolveChromeLaunchOptions(warmDir));
		const page = ctx.pages()[0] || (await ctx.newPage());
		await page.goto(`${baseUrl}/`, { waitUntil: 'load', timeout: 30_000 });
		await waitForPageHydrated(page, 'WarmupHome');
		await page.goto(`${baseUrl}/000000#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`, {
			waitUntil: 'load',
			timeout: 30_000
		});
		await waitForPageHydrated(page, 'WarmupPin');
		await sleep(800);
	} finally {
		await ctx?.close().catch(() => {});
		safeRmSync(warmDir);
	}
}

async function runSuite({ suite, baseUrl, fixturePath, benchRoot }) {
	const suiteDir = fs.mkdtempSync(path.join(benchRoot, `${suite.id}-`));
	const txProfileDir = path.join(suiteDir, 'chrome-tx');
	const rxProfileDir = path.join(suiteDir, 'chrome-rx');
	fs.mkdirSync(txProfileDir, { recursive: true });
	fs.mkdirSync(rxProfileDir, { recursive: true });

	const consoleErrors = [];
	let txContext = null;
	let rxContext = null;

	try {
		txContext = await chromium.launchPersistentContext(
			txProfileDir,
			resolveChromeLaunchOptions(txProfileDir)
		);
		rxContext = await chromium.launchPersistentContext(
			rxProfileDir,
			resolveChromeLaunchOptions(rxProfileDir)
		);

		// Headless Chromium cannot show native OS Save File pickers cleanly; direct into OPFS zero-RAM path.
		await rxContext.addInitScript(() => {
			delete window.showSaveFilePicker;
		});

		const txPage = txContext.pages()[0] || (await txContext.newPage());
		const rxPage = rxContext.pages()[0] || (await rxContext.newPage());
		const verboseTicks = process.env.BENCH_VERBOSE === '1';
		attachPageMonitors(txPage, `${suite.id}:TX`, consoleErrors);
		attachPageMonitors(rxPage, `${suite.id}:RX`, consoleErrors);
		if (verboseTicks) {
			txPage.on('framenavigated', (f) => {
				if (f === txPage.mainFrame() && f.url() !== 'about:blank') {
					console.log(`  [nav TX] ${f.url()}`);
				}
			});
			rxPage.on('framenavigated', (f) => {
				if (f === rxPage.mainFrame() && f.url() !== 'about:blank') {
					console.log(`  [nav RX] ${f.url()}`);
				}
			});
		}

		await txPage.goto(`${baseUrl}/${suite.senderQuery}`, { waitUntil: 'load', timeout: 30_000 });
		const initTx = await waitForPageHydrated(txPage, 'Sender');

		if (suite.stealth) {
			const stealthBtn = txPage.locator('button[aria-label="Hide My IP (Stealth Relay)"]');
			await stealthBtn.waitFor({ state: 'visible', timeout: 10_000 });
			const checked = await stealthBtn.getAttribute('aria-checked');
			if (checked !== 'true') {
				await stealthBtn.click();
			}
			await txPage.waitForFunction(() => {
				const btn = document.querySelector('button[aria-label="Hide My IP (Stealth Relay)"]');
				return btn?.getAttribute('aria-checked') === 'true';
			});
		}

		const fileInput = txPage.locator('#desktop-file-input');
		await fileInput.waitFor({ state: 'attached', timeout: 15_000 });
		await fileInput.setInputFiles(fixturePath);

		const shareUrlLocator = txPage.locator('.share-url-row .share-url-text');
		await shareUrlLocator.waitFor({ state: 'visible', timeout: 20_000 });
		const rawShareUrl = (await shareUrlLocator.textContent())?.trim() ?? '';
		if (!rawShareUrl) {
			throw new Error('Sender did not expose share URL in .share-url-row .share-url-text');
		}
		const rxUrl = suite.rewriteRxUrl(rawShareUrl);

		await rxPage.goto(rxUrl, { waitUntil: 'load', timeout: 30_000 });
		const initRx = await waitForPageHydrated(rxPage, 'Receiver');

		const downloadBtn = rxPage.locator('button:has-text("DOWNLOAD FILE")');
		await downloadBtn.waitFor({ state: 'visible', timeout: 20_000 });
		await rxPage.waitForFunction(
			() => {
				const btn = Array.from(document.querySelectorAll('button')).find((b) =>
					b.textContent?.includes('DOWNLOAD FILE')
				);
				return Boolean(btn && !btn.hasAttribute('disabled'));
			},
			null,
			{ timeout: 15_000 }
		);

		let resolvedDownload = null;
		rxPage.on('download', (dl) => {
			resolvedDownload = dl;
		});

		const startedAt = performance.now();
		await downloadBtn.click();

		const deadline = Date.now() + SUITE_TIMEOUT_MS;
		let txDoneAt = null;
		let rxDoneAt = null;
		let tx100RxPct = null;
		let maxDesyncPct = 0;
		let peakTxMBps = 0;
		let peakRxMBps = 0;
		let minFloorMBps = Number.POSITIVE_INFINITY;
		let peakTxHeapMB = 0;
		let peakRxHeapMB = 0;
		let maxRxSpills = 0;
		let sumTxDiskReadMs = 0;
		let sumTxCryptoMs = 0;
		let sumTxStallMs = 0;
		let maxRxOpfsMs = 0;
		let bottleneckCounts = {};
		let activeSampleTx = null;
		let activeSampleRx = null;
		let lastTx = null;
		let lastRx = null;

		let lastProgressLogAt = performance.now();
		while (Date.now() < deadline) {
			const [txState, rxState] = await Promise.all([
				readMetricsAndHeap(txPage),
				readMetricsAndHeap(rxPage)
			]);
			const tx = txState.snap;
			const rx = rxState.snap;
			lastTx = tx;
			lastRx = rx;

			if (txState.heapMB !== null) peakTxHeapMB = Math.max(peakTxHeapMB, txState.heapMB);
			if (rxState.heapMB !== null) peakRxHeapMB = Math.max(peakRxHeapMB, rxState.heapMB);

			if (!tx || !rx) {
				await sleep(POLL_INTERVAL_MS);
				continue;
			}

			if (tx.status === 'error' || rx.status === 'error') {
				throw new Error(
					`Transfer entered error state (tx=${tx.status} "${tx.errorMessage ?? ''}", rx=${rx.status} "${rx.errorMessage ?? ''}")`
				);
			}

			if (tx.speedMBps > peakTxMBps) peakTxMBps = tx.speedMBps;
			if (rx.speedMBps > peakRxMBps) peakRxMBps = rx.speedMBps;

			if (tx.status === 'transferring') {
				sumTxDiskReadMs = Math.max(sumTxDiskReadMs, tx.telemetry?.diskReadMs ?? 0);
				sumTxCryptoMs = Math.max(sumTxCryptoMs, tx.telemetry?.cryptoMs ?? 0);
				sumTxStallMs = Math.max(sumTxStallMs, tx.telemetry?.backpressureStallMs ?? 0);
				const b = tx.telemetry?.bottleneck || 'UNKNOWN';
				bottleneckCounts[b] = (bottleneckCounts[b] || 0) + 1;
				if (tx.activeRoute === suite.expectedRoute) activeSampleTx = tx;
			}
			if (rx.status === 'transferring') {
				maxRxSpills = Math.max(maxRxSpills, rx.telemetry?.spilledCount ?? 0);
				maxRxOpfsMs = Math.max(maxRxOpfsMs, rx.telemetry?.opfsWriteMs ?? 0);
				if (rx.activeRoute === suite.expectedRoute) activeSampleRx = rx;
			}

			const midTransfer =
				rx.status === 'transferring' && rx.progressPercent >= 12 && rx.progressPercent <= 92;
			if (midTransfer && rx.speedMBps > 0) {
				minFloorMBps = Math.min(minFloorMBps, rx.speedMBps);
			}

			const desync = Math.abs((tx.progressPercent ?? 0) - (rx.progressPercent ?? 0));
			if (verboseTicks && performance.now() - lastProgressLogAt >= 1000) {
				lastProgressLogAt = performance.now();
				console.log(
					`  [tick ${((performance.now() - startedAt) / 1000).toFixed(1)}s] ` +
						`TX=${tx.progressPercent.toFixed(1)}% (${tx.speedMBps}MB/s stall=${tx.telemetry?.backpressureStallMs}ms ${tx.telemetry?.bottleneck}) ` +
						`RX=${rx.progressPercent.toFixed(1)}% (${rx.speedMBps}MB/s opfs=${rx.telemetry?.opfsWriteMs}ms ringQ=${Math.round((rx.telemetry?.ringQueuedBytes ?? 0) / 1024)}KB spill=${rx.telemetry?.spilledCount}) ` +
						`${tx.telemetry?.slotDebugSummary ?? ''}`
				);
			}
			if (desync > maxDesyncPct) {
				maxDesyncPct = desync;
			}
			if (tx.progressPercent >= 100 && tx100RxPct === null) {
				tx100RxPct = rx.progressPercent;
			}

			if (tx.status === 'done' && txDoneAt === null) txDoneAt = performance.now();
			if (rx.status === 'done' && rxDoneAt === null) rxDoneAt = performance.now();

			if (txDoneAt !== null && rxDoneAt !== null) {
				break;
			}

			const firstDoneAt = txDoneAt ?? rxDoneAt;
			if (firstDoneAt !== null && performance.now() - firstDoneAt > PEER_SETTLE_TIMEOUT_MS) {
				throw new Error(
					`Peer did not settle to done within ${PEER_SETTLE_TIMEOUT_MS}ms (tx=${tx.status}@${tx.progressPercent}%, rx=${rx.status}@${rx.progressPercent}%)`
				);
			}

			await sleep(POLL_INTERVAL_MS);
		}

		if (txDoneAt === null || rxDoneAt === null || !lastTx || !lastRx) {
			throw new Error(
				`Benchmark timed out after ${SUITE_TIMEOUT_MS}ms (tx=${lastTx?.status}@${lastTx?.progressPercent}%, rx=${lastRx?.status}@${lastRx?.progressPercent}%)`
			);
		}

		if (!resolvedDownload) {
			await sleep(300);
		}
		if (resolvedDownload) {
			await Promise.race([resolvedDownload.path().catch(() => {}), sleep(5000)]);
		}

		const wallMs = Math.max(1, rxDoneAt - startedAt);
		const wallAvgMBps = (FIXTURE_BYTES / (1024 * 1024)) / (wallMs / 1000);
		const finalTxTelemetry = activeSampleTx?.telemetry ?? lastTx.telemetry;
		const finalRxTelemetry = activeSampleRx?.telemetry ?? lastRx.telemetry;

		const result = {
			id: suite.id,
			label: suite.label,
			wallSecs: wallMs / 1000,
			wallAvgMBps,
			peakMBps: Math.max(peakRxMBps, peakTxMBps),
			minFloorMBps: Number.isFinite(minFloorMBps) ? minFloorMBps : 0,
			verifyMs: lastRx.verifyMs,
			tx100RxPct: tx100RxPct ?? lastRx.progressPercent,
			maxDesyncPct,
			peakTxHeapMB,
			peakRxHeapMB,
			senderIsolated: Boolean(initTx.crossOriginIsolated && lastTx.crossOriginIsolated),
			receiverIsolated: Boolean(initRx.crossOriginIsolated && lastRx.crossOriginIsolated),
			txRoute: activeSampleTx?.activeRoute ?? lastTx.activeRoute,
			rxRoute: activeSampleRx?.activeRoute ?? lastRx.activeRoute,
			txDtlsNative: Boolean(activeSampleTx?.dtlsNativeActive || lastTx.dtlsNativeActive),
			rxDtlsNative: Boolean(activeSampleRx?.dtlsNativeActive || lastRx.dtlsNativeActive),
			txAllocMode: finalTxTelemetry?.allocMode ?? '--',
			rxAllocMode: finalRxTelemetry?.allocMode ?? '--',
			rxActiveMode: finalRxTelemetry?.activeMode ?? '--',
			rxHashMode: finalRxTelemetry?.hashMode ?? '--',
			dtlsCipher: finalRxTelemetry?.dtlsCipher ?? '--',
			activePcs: finalRxTelemetry?.activePcs ?? 0,
			chunkBytes: finalRxTelemetry?.chunkBytes ?? 0,
			rttMs: finalRxTelemetry?.rttMs ?? 0,
			spilledCount: Math.max(maxRxSpills, lastRx.telemetry?.spilledCount ?? 0),
			bottleneck: finalTxTelemetry?.bottleneck ?? '--',
			bottleneckCounts,
			maxTxDiskReadMs: sumTxDiskReadMs,
			maxTxCryptoMs: sumTxCryptoMs,
			maxTxStallMs: sumTxStallMs,
			maxRxOpfsMs,
			txHash: lastTx.blake3Digest ?? '',
			rxHash: lastRx.blake3Digest ?? '',
			integrityStatus: lastRx.integrityStatus ?? 'unknown',
			consoleErrors
		};

		const failures = [];
		if (!SHA_64_HEX_RE.test(result.txHash)) {
			failures.push(`Invalid sender BLAKE3 digest: "${result.txHash}"`);
		}
		if (result.rxHash !== result.txHash) {
			failures.push(`BLAKE3 mismatch: TX=${result.txHash} vs RX=${result.rxHash}`);
		}
		if (result.integrityStatus !== 'verified') {
			failures.push(`Expected RX integrityStatus === 'verified', got '${result.integrityStatus}'`);
		}
		if (consoleErrors.length > 0) {
			failures.push(`Uncaught console/page errors (${consoleErrors.length}): ${consoleErrors[0]}`);
		}
		failures.push(...suite.assertSuite(result));

		return { ...result, passed: failures.length === 0, failures };
	} catch (err) {
		const extra = consoleErrors.length > 0 ? `\nErrors:\n${consoleErrors.join('\n')}` : '';
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`${msg}${extra}`);
	} finally {
		await txContext?.close().catch(() => {});
		await rxContext?.close().catch(() => {});
		safeRmSync(suiteDir);
	}
}

function printReport(results) {
	console.log('\n================================================================================');
	console.log(' SHAREENGINE v3.0.1 — 500 MiB HEADLESS BENCHMARK REPORT');
	console.log('================================================================================');

	const rows = results.map((r) => ({
		Suite: r.label,
		Route: r.rxRoute,
		Mode: r.rxActiveMode,
		Alloc: r.rxAllocMode,
		Hash: r.rxHashMode,
		'Wall (s)': r.wallSecs.toFixed(2),
		'Avg MB/s': r.wallAvgMBps.toFixed(1),
		'Peak MB/s': r.peakMBps.toFixed(1),
		'Floor MB/s': r.minFloorMBps.toFixed(1),
		'Verify ms': r.verifyMs !== null ? r.verifyMs.toFixed(1) : '--',
		'TX100->RX%': `${r.tx100RxPct.toFixed(1)}%`,
		'MaxDesync%': `${r.maxDesyncPct.toFixed(1)}%`,
		'Heap TX/RX': `${r.peakTxHeapMB}/${r.peakRxHeapMB}MB`,
		'PCs/Chunk': `${r.activePcs}/${Math.round(r.chunkBytes / 1024)}KB`,
		Spills: r.spilledCount ?? 0,
		Bottleneck: r.bottleneck ?? '--',
		BLAKE3: r.txHash && r.txHash === r.rxHash ? `${r.txHash.slice(0, 12)}...` : 'MISMATCH',
		Result: r.passed ? 'PASS' : 'FAIL'
	}));
	console.table(rows);

	for (const r of results) {
		console.log(
			`[diag] ${r.label}: cipher=${r.dtlsCipher || '--'} rtt=${r.rttMs ?? 0}ms spills=${r.spilledCount ?? 0} ` +
				`maxTxDisk=${r.maxTxDiskReadMs ?? 0}ms maxTxCrypto=${r.maxTxCryptoMs ?? 0}ms maxTxStall=${r.maxTxStallMs ?? 0}ms ` +
				`maxRxOpfs=${r.maxRxOpfsMs ?? 0}ms bottlenecks=${JSON.stringify(r.bottleneckCounts ?? {})}`
		);
	}

	for (const r of results) {
		if (!r.passed) {
			console.error(`\n[FAIL] ${r.label}:`);
			for (const msg of r.failures) {
				console.error(`  - ${msg}`);
			}
			if (r.consoleErrors.length > 0) {
				console.error('  Console/Page Errors:');
				for (const err of r.consoleErrors) {
					console.error(`    * ${err}`);
				}
			}
		}
	}
}

async function main() {
	const benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shareengine-bench-'));
	const fixturePath = path.join(benchRoot, 'shareengine-bench-500mb.bin');
	const usageFilePath = path.join(benchRoot, 'usage-bench.json');
	let backendProc = null;
	let frontendProc = null;
	let cleanupStarted = false;

	const cleanup = async () => {
		if (cleanupStarted) return;
		cleanupStarted = true;
		await frontendProc?.killTree().catch(() => {});
		await backendProc?.killTree().catch(() => {});
		safeRmSync(benchRoot);
	};

	const onSignal = (sig) => {
		console.error(`\nReceived ${sig}, cleaning up processes and ${benchRoot}...`);
		void cleanup().finally(() => process.exit(130));
	};
	process.on('SIGINT', onSignal);
	process.on('SIGTERM', onSignal);

	try {
		const backendBin = findBackendBinary(REPO_ROOT);
		const viteBin = path.join(FRONTEND_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
		if (!fs.existsSync(viteBin)) {
			throw new Error(`Vite CLI not found at ${viteBin}`);
		}

		const backendPort = await getFreePort();
		const frontendPort = await getFreePort();
		const baseUrl = `http://127.0.0.1:${frontendPort}`;

		console.log(`[bench] Temp root (os.tmpdir): ${benchRoot}`);
		console.log(`[bench] Generating 500 MiB incompressible fixture (${FIXTURE_BYTES} bytes)...`);
		const genStart = performance.now();
		await createRandomFixture(fixturePath, FIXTURE_BYTES);
		console.log(`[bench] Fixture ready in ${((performance.now() - genStart) / 1000).toFixed(2)}s`);

		console.log(`[bench] Starting Rust backend on 127.0.0.1:${backendPort}...`);
		backendProc = spawnManagedProcess({
			command: backendBin,
			args: [],
			cwd: benchRoot,
			label: 'shareengine-backend',
			env: {
				...process.env,
				ENV: 'development',
				PORT: String(backendPort),
				WT_ENABLED: 'false',
				USAGE_FILE_PATH: usageFilePath,
				ALLOWED_ORIGIN: `${baseUrl},http://localhost:${frontendPort}`
			}
		});
		await waitForHttpReady({
			url: `http://127.0.0.1:${backendPort}/health`,
			proc: backendProc,
			timeoutMs: 20_000
		});

		console.log(`[bench] Starting Vite frontend on ${baseUrl}...`);
		frontendProc = spawnManagedProcess({
			command: process.execPath,
			args: [viteBin, 'dev', '--host', '127.0.0.1', '--port', String(frontendPort), '--strictPort'],
			cwd: FRONTEND_DIR,
			label: 'vite-dev',
			env: {
				...process.env,
				VITE_API_URL: `http://127.0.0.1:${backendPort}`,
				VITE_WS_URL: `ws://127.0.0.1:${backendPort}`
			}
		});
		await waitForHttpReady({
			url: `${baseUrl}/`,
			proc: frontendProc,
			timeoutMs: 25_000,
			validateResponse: (res) => {
				const coop = res.headers.get('cross-origin-opener-policy');
				const coep = res.headers.get('cross-origin-embedder-policy');
				return coop === 'same-origin' && coep === 'require-corp';
			}
		});

		console.log('[bench] Warming up Vite module graph...');
		await warmUpViteServer({ baseUrl, benchRoot });

		const suiteArg = process.argv.find((a) => a.startsWith('--suite='));
		const suiteFilter = suiteArg ? suiteArg.slice('--suite='.length).split(',') : null;
		const suitesToRun = suiteFilter ? SUITES.filter((s) => suiteFilter.includes(s.id)) : SUITES;

		const results = [];
		for (const suite of suitesToRun) {
			console.log(`\n[bench] Running suite: ${suite.label}...`);
			try {
				const res = await runSuite({ suite, baseUrl, fixturePath, benchRoot });
				results.push(res);
				console.log(
					`[bench] ${suite.label} -> ${res.passed ? 'PASS' : 'FAIL'} (${res.wallAvgMBps.toFixed(1)} MB/s avg, peak ${res.peakMBps.toFixed(1)} MB/s, verify ${res.verifyMs ?? '--'} ms)`
				);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				console.error(`[bench] ${suite.label} CRASHED: ${msg}`);
				results.push({
					id: suite.id,
					label: suite.label,
					wallSecs: 0,
					wallAvgMBps: 0,
					peakMBps: 0,
					minFloorMBps: 0,
					verifyMs: null,
					tx100RxPct: 0,
					maxDesyncPct: 0,
					peakTxHeapMB: 0,
					peakRxHeapMB: 0,
					txRoute: '--',
					rxRoute: '--',
					rxActiveMode: '--',
					rxAllocMode: '--',
					rxHashMode: '--',
					activePcs: 0,
					chunkBytes: 0,
					txHash: '',
					rxHash: '',
					consoleErrors: [],
					passed: false,
					failures: [msg]
				});
			}
		}

		printReport(results);

		if (results.some((r) => !r.passed)) {
			process.exitCode = 1;
		}
	} finally {
		process.off('SIGINT', onSignal);
		process.off('SIGTERM', onSignal);
		await cleanup();
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
