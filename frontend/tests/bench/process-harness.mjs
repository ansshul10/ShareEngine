import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/**
 * Reserves and returns an available loopback TCP port on 127.0.0.1.
 */
export function getFreePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.on('error', reject);
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			srv.close((err) => {
				if (err) reject(err);
				else resolve(port);
			});
		});
	});
}

/**
 * Locates the built Rust backend executable (preferring release over debug).
 */
export function findBackendBinary(repoRoot) {
	const ext = process.platform === 'win32' ? '.exe' : '';
	const candidates = [
		path.join(repoRoot, 'backend', 'target', 'release', `shareengine-backend${ext}`),
		path.join(repoRoot, 'backend', 'target', 'debug', `shareengine-backend${ext}`)
	];
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}
	throw new Error(
		`Could not find built shareengine-backend binary in release or debug target directories:\n${candidates.join('\n')}`
	);
}

/**
 * Generates an incompressible random binary file in chunks to limit memory usage.
 */
export async function createRandomFixture(filePath, totalBytes) {
	const chunkBytes = 4 * 1024 * 1024;
	const buf = Buffer.allocUnsafe(chunkBytes);
	const handle = await fs.promises.open(filePath, 'w');
	let written = 0;
	try {
		while (written < totalBytes) {
			const sliceLen = Math.min(chunkBytes, totalBytes - written);
			crypto.randomFillSync(buf, 0, sliceLen);
			await handle.write(buf, 0, sliceLen, written);
			written += sliceLen;
		}
	} finally {
		await handle.close();
	}
}

/**
 * Spawns a managed child process with rolling log capture and tree-kill cleanup.
 */
export function spawnManagedProcess({ command, args, cwd, env, label, maxLogLines = 60 }) {
	const logs = [];
	const pushLog = (prefix, chunk) => {
		const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
		for (const line of lines) {
			logs.push(`[${prefix}] ${line}`);
			if (logs.length > maxLogLines) logs.shift();
		}
	};

	const child = spawn(command, args, {
		cwd,
		env,
		stdio: ['ignore', 'pipe', 'pipe'],
		windowsHide: true
	});

	child.stdout?.on('data', (chunk) => pushLog('out', chunk));
	child.stderr?.on('data', (chunk) => pushLog('err', chunk));

	const killTree = async () => {
		if (!child.pid || child.killed || child.exitCode !== null) return;
		if (process.platform === 'win32') {
			try {
				execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
					stdio: 'ignore',
					windowsHide: true
				});
			} catch {
				try {
					child.kill('SIGKILL');
				} catch {
					// Already exited
				}
			}
			return;
		}

		try {
			child.kill('SIGTERM');
		} catch {
			// Already exited
		}
		await new Promise((r) => setTimeout(r, 400));
		if (child.exitCode === null) {
			try {
				child.kill('SIGKILL');
			} catch {
				// Already exited
			}
		}
	};

	return {
		child,
		label,
		getLogs: () => logs.join('\n'),
		killTree
	};
}

/**
 * Polls an HTTP endpoint until it returns 200 OK (and optional header predicate).
 */
export async function waitForHttpReady({
	url,
	timeoutMs = 20_000,
	proc = null,
	validateResponse = null
}) {
	const deadline = Date.now() + timeoutMs;
	let lastErr = '';
	while (Date.now() < deadline) {
		if (proc && proc.child.exitCode !== null) {
			throw new Error(
				`${proc.label} exited prematurely with code ${proc.child.exitCode}.\nLogs:\n${proc.getLogs()}`
			);
		}
		try {
			const res = await fetch(url);
			if (res.ok) {
				if (!validateResponse || (await validateResponse(res))) {
					return;
				}
				lastErr = 'Response validation failed';
			} else {
				lastErr = `HTTP ${res.status}`;
			}
		} catch (err) {
			lastErr = err instanceof Error ? err.message : String(err);
		}
		await new Promise((r) => setTimeout(r, 200));
	}
	const extra = proc ? `\n${proc.label} logs:\n${proc.getLogs()}` : '';
	throw new Error(`Timed out waiting for ${url} (${lastErr})${extra}`);
}

/**
 * Removes a temp directory cleanly with Windows handle retry safety.
 */
export function safeRmSync(targetPath) {
	if (!targetPath || !fs.existsSync(targetPath)) return;
	try {
		fs.rmSync(targetPath, {
			recursive: true,
			force: true,
			maxRetries: 8,
			retryDelay: 150
		});
	} catch {
		// Best-effort OS temp cleanup
	}
}

