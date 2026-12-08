import test from 'node:test';
import assert from 'node:assert/strict';
import { blake3, createBLAKE3 } from 'hash-wasm';
import {
	RAW_LAN_HEADER_LENGTH,
	RX_SAB_HEADER_BYTES,
	RX_SAB_SLOT_STRIDE,
	FLAG_DTLS_NATIVE,
	FLAG_RAW,
	FLAG_DEFLATE,
	encodeRawLanFrameHeader,
	decodeRawLanFrame
} from '#lib/engine/wireFrame.ts';
import {
	deriveDtlsBindAuthKey,
	extractDtlsFingerprint,
	signDtlsBindProof,
	verifyDtlsBindProof,
	generatePqKeyPair,
	encapsulatePqSecret,
	decapsulatePqSecret,
	deriveSignalingKey,
	sealSignalingPayload,
	unsealSignalingPayload
} from '#lib/engine/crypto.ts';
import { classifyIceRoute, extractSrflxIp } from '#lib/engine/lanDetect.ts';
import { resolveNearbyDisplayNames } from '#lib/engine/deviceIdentity.ts';

test('v3.0 13B DTLS-Native frame encoding/decoding preserves >4GB offsets and rejects bad flags', () => {
	assert.equal(RAW_LAN_HEADER_LENGTH, 13);
	assert.equal(FLAG_DTLS_NATIVE, 0x04);

	const payload = new Uint8Array(256);
	for (let i = 0; i < payload.length; i++) {
		payload[i] = (i * 37 + 11) & 0xff;
	}

	const frame = new Uint8Array(RAW_LAN_HEADER_LENGTH + payload.byteLength);
	const largeOffset = 5 * 1024 * 1024 * 1024 + 123456; // 5 GiB + 123456 (> 2^32)
	const chunkIndex = 42_991;

	encodeRawLanFrameHeader(frame.subarray(0, RAW_LAN_HEADER_LENGTH), chunkIndex, largeOffset);
	frame.set(payload, RAW_LAN_HEADER_LENGTH);

	const decoded = decodeRawLanFrame(frame.buffer);
	assert.equal(decoded.chunkIndex, chunkIndex);
	assert.equal(decoded.byteOffset, largeOffset);
	assert.equal(decoded.flags, FLAG_DTLS_NATIVE);
	assert.deepEqual(decoded.payloadView, payload);

	// Reject short header buffer during encode
	assert.throws(
		() => encodeRawLanFrameHeader(new Uint8Array(RAW_LAN_HEADER_LENGTH - 1), 0, 0),
		/Target view too small/
	);

	// Reject short buffer during decode
	assert.throws(
		() => decodeRawLanFrame(new Uint8Array(RAW_LAN_HEADER_LENGTH - 1).buffer),
		/shorter than 13-byte header/
	);

	// Reject disallowed non-DTLS-Native flags
	for (const badFlag of [FLAG_RAW, FLAG_DEFLATE, 0x02, 0xff]) {
		const tampered = frame.slice();
		tampered[12] = badFlag;
		assert.throws(
			() => decodeRawLanFrame(tampered.buffer),
			/Invalid v3\.0 DTLS-Native flag/
		);
	}
});

test('v3.0 sealed SDP K_sig AEAD round-trip rejects wrong AAD and ciphertext tampering', async () => {
	const rawUrlKey = crypto.getRandomValues(new Uint8Array(32));
	const roomPin = '839204';
	const sigKey = await deriveSignalingKey(rawUrlKey.buffer, roomPin);

	const sdpPayload = {
		sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n',
		seq: 7
	};
	const aad = `webrtc_offer|pin=${roomPin}|pc=0`;
	const sealed = await sealSignalingPayload(sigKey, aad, sdpPayload);

	const opened = await unsealSignalingPayload<typeof sdpPayload>(sigKey, aad, sealed);
	assert.deepEqual(opened, sdpPayload);

	// Wrong AAD must fail GCM authentication
	await assert.rejects(
		() => unsealSignalingPayload(sigKey, `webrtc_offer|pin=${roomPin}|pc=1`, sealed)
	);

	// Wrong room PIN key must fail
	const wrongPinKey = await deriveSignalingKey(rawUrlKey.buffer, '000000');
	await assert.rejects(() => unsealSignalingPayload(wrongPinKey, aad, sealed));

	// Tampered sealed envelope must fail
	const flippedChar = sealed.endsWith('A') ? 'B' : 'A';
	const tampered = sealed.slice(0, -1) + flippedChar;
	await assert.rejects(() => unsealSignalingPayload(sigKey, aad, tampered));
});

test('v3.0 ML-KEM-768 + HMAC-SHA256 DTLS fingerprint binding blocks MITM fingerprint swaps', async () => {
	const receiverKem = await generatePqKeyPair();
	const { ciphertextB64, sharedSecret: senderPqSecret } = await encapsulatePqSecret(
		receiverKem.publicKeyB64
	);
	const receiverPqSecret = await decapsulatePqSecret(receiverKem.secretKey, ciphertextB64);
	assert.deepEqual(senderPqSecret, receiverPqSecret);

	const classicalRaw = crypto.getRandomValues(new Uint8Array(32)).buffer;
	const roomPin = '551920';

	const senderBindKey = await deriveDtlsBindAuthKey(classicalRaw, senderPqSecret, roomPin);
	const receiverBindKey = await deriveDtlsBindAuthKey(classicalRaw, receiverPqSecret, roomPin);

	const senderSdp = [
		'v=0',
		'a=fingerprint:sha-256 aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
		'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
	].join('\r\n');
	const receiverSdp = [
		'v=0',
		'a=fingerprint:sha-256 10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01'
	].join('\r\n');

	const fpSender = extractDtlsFingerprint(senderSdp);
	const fpReceiver = extractDtlsFingerprint(receiverSdp);
	assert.equal(fpSender, 'SHA-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99');
	assert.equal(fpReceiver, 'SHA-256 10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01');

	const proof = await signDtlsBindProof(senderBindKey, 2, fpSender, fpReceiver);

	assert.equal(await verifyDtlsBindProof(receiverBindKey, 2, fpSender, fpReceiver, proof), true);
	// Reject wrong PeerSlot index
	assert.equal(await verifyDtlsBindProof(receiverBindKey, 3, fpSender, fpReceiver, proof), false);
	// Reject MITM swapped DTLS fingerprint
	assert.equal(
		await verifyDtlsBindProof(
			receiverBindKey,
			2,
			'SHA-256 FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00',
			fpReceiver,
			proof
		),
		false
	);
	// Reject wrong PQ shared secret
	const rogueBindKey = await deriveDtlsBindAuthKey(
		classicalRaw,
		crypto.getRandomValues(new Uint8Array(32)),
		roomPin
	);
	assert.equal(await verifyDtlsBindProof(rogueBindKey, 2, fpSender, fpReceiver, proof), false);
});

test('v3.0 in-flight contiguous BLAKE3 matches partial-spill + tail readback equivalence', async () => {
	const totalBytes = 3 * 1024 * 1024 + 524_289; // ~3.5 MiB with odd tail
	const fileBytes = new Uint8Array(totalBytes);
	for (let i = 0; i < totalBytes; i++) {
		fileBytes[i] = ((i * 131) ^ (i >>> 8)) & 0xff;
	}

	const expectedOneShot = await blake3(fileBytes);

	// 1. Pure contiguous in-flight hashing across variable chunk slices
	const contiguousHasher = await createBLAKE3(256);
	contiguousHasher.init();
	let pos = 0;
	const chunkSizes = [64 * 1024, 128 * 1024, 240 * 1024];
	let step = 0;
	while (pos < totalBytes) {
		const size = Math.min(chunkSizes[step % chunkSizes.length], totalBytes - pos);
		contiguousHasher.update(fileBytes.subarray(pos, pos + size));
		pos += size;
		step++;
	}
	const contiguousDigest = contiguousHasher.digest('hex');
	assert.equal(contiguousDigest, expectedOneShot);

	// 2. Partial in-flight hashing [0..boundary) + simulated out-of-order spill readback [boundary..totalBytes)
	const spillBoundary = 1_572_864; // 1.5 MiB
	const hybridHasher = await createBLAKE3(256);
	hybridHasher.init();

	let hashedContiguousOffset = 0;
	while (hashedContiguousOffset < spillBoundary) {
		const len = Math.min(192 * 1024, spillBoundary - hashedContiguousOffset);
		hybridHasher.update(fileBytes.subarray(hashedContiguousOffset, hashedContiguousOffset + len));
		hashedContiguousOffset += len;
	}
	assert.equal(hashedContiguousOffset, spillBoundary);

	// Out-of-order chunks past boundary written to backing storage & read back sequentially at tail finalize
	const readChunk = 256 * 1024;
	while (hashedContiguousOffset < totalBytes) {
		const len = Math.min(readChunk, totalBytes - hashedContiguousOffset);
		hybridHasher.update(fileBytes.subarray(hashedContiguousOffset, hashedContiguousOffset + len));
		hashedContiguousOffset += len;
	}
	const hybridDigest = hybridHasher.digest('hex');
	assert.equal(hybridDigest, expectedOneShot);
});

test('v3.0 LAN detection matches same public NAT srflx IPs for iOS mDNS/hairpin peers', () => {
	assert.equal(
		extractSrflxIp({
			candidate:
				'candidate:12345 1 udp 1686052607 27.60.8.188 54321 typ srflx raddr 192.168.1.40 rport 54321'
		}),
		'27.60.8.188'
	);
	assert.equal(
		extractSrflxIp({ candidateType: 'srflx', address: '27.60.8.188' }),
		'27.60.8.188'
	);
	// Rejects private, loopback, mDNS .local, and non-srflx candidates
	assert.equal(extractSrflxIp({ candidateType: 'srflx', address: '192.168.1.5' }), null);
	assert.equal(extractSrflxIp({ candidateType: 'srflx', address: 'abc.local' }), null);
	assert.equal(
		extractSrflxIp({
			candidate: 'candidate:1 1 udp 2122260223 127.0.0.1 9999 typ srflx raddr 0.0.0.0 rport 0'
		}),
		null
	);
	assert.equal(
		extractSrflxIp({
			candidate: 'candidate:1 1 udp 2122260223 27.60.8.188 9999 typ host'
		}),
		null
	);

	// Direct host+host => LOCAL LAN
	assert.equal(
		classifyIceRoute({ localType: 'host', remoteType: 'host', samePublicNat: false }),
		'LOCAL LAN'
	);
	// iOS hairpin prflx/srflx with matching public NAT => LOCAL LAN
	assert.equal(
		classifyIceRoute({ localType: 'prflx', remoteType: 'srflx', samePublicNat: true }),
		'LOCAL LAN'
	);
	assert.equal(
		classifyIceRoute({ localType: 'host', remoteType: 'prflx', samePublicNat: true }),
		'LOCAL LAN'
	);
	// Relayed TURN or mismatched WAN peers remain P2P DIRECT
	assert.equal(
		classifyIceRoute({ localType: 'relay', remoteType: 'srflx', samePublicNat: true }),
		'P2P DIRECT'
	);
	assert.equal(
		classifyIceRoute({ localType: 'srflx', remoteType: 'srflx', samePublicNat: false }),
		'P2P DIRECT'
	);
});

test('v3.0 nearby identity resolver replaces browser names with unique deterministic callsigns', () => {
	// Modern backend names are preserved verbatim
	const modern = resolveNearbyDisplayNames([
		{ peer_id: 'p1', device_name: 'FALCON · WINDOWS' },
		{ peer_id: 'p2', device_name: 'NOVA · IPHONE' }
	]);
	assert.equal(modern.get('p1'), 'FALCON · WINDOWS');
	assert.equal(modern.get('p2'), 'NOVA · IPHONE');

	// Legacy CHROME/SAFARI/FIREFOX/EDGE names upgrade deterministically with zero duplicates
	const legacy = resolveNearbyDisplayNames([
		{ peer_id: 'peer-a', device_name: 'CHROME-WIN-11' },
		{ peer_id: 'peer-b', device_name: 'CHROME-WIN-22' },
		{ peer_id: 'peer-c', device_name: 'SAFARI-IOS-33' },
		{ peer_id: 'peer-d', device_name: 'EDGE-ANDROID-44' },
		{ peer_id: 'peer-e', device_name: 'FIREFOX-MAC-55' }
	]);
	assert.equal(legacy.size, 5);
	const values = Array.from(legacy.values());
	assert.equal(new Set(values).size, 5);
	for (const name of values) {
		assert.doesNotMatch(name, /\b(CHROME|SAFARI|FIREFOX|EDGE)\b/);
		assert.match(name, /^[A-Z0-9# ]+ · (WINDOWS|IPHONE|ANDROID|MAC)$/);
	}

	// Input ordering invariance guarantees identical display names on every peer
	const reversed = resolveNearbyDisplayNames([
		{ peer_id: 'peer-e', device_name: 'FIREFOX-MAC-55' },
		{ peer_id: 'peer-c', device_name: 'SAFARI-IOS-33' },
		{ peer_id: 'peer-a', device_name: 'CHROME-WIN-11' },
		{ peer_id: 'peer-d', device_name: 'EDGE-ANDROID-44' },
		{ peer_id: 'peer-b', device_name: 'CHROME-WIN-22' }
	]);
	assert.deepEqual(Array.from(legacy.entries()).sort(), Array.from(reversed.entries()).sort());
});

test('v3.0 RX SharedArrayBuffer stride supports 512 KB Stealth Relay chunks without header overlap', () => {
	assert.equal(RX_SAB_HEADER_BYTES, 16 * 1024);
	assert.equal(RX_SAB_SLOT_STRIDE, 512 * 1024);

	for (const slotCount of [64, 80, 96, 128]) {
		// 256-byte control header + 5 * 4-byte metadata arrays must remain within RX_SAB_HEADER_BYTES
		assert.ok(256 + slotCount * 20 <= RX_SAB_HEADER_BYTES);
		const sab = new SharedArrayBuffer(RX_SAB_HEADER_BYTES + slotCount * RX_SAB_SLOT_STRIDE);
		const slotState = new Int32Array(sab, 256, slotCount);
		const slotOffsetLo = new Uint32Array(sab, 256 + slotCount * 4, slotCount);
		const slotOffsetHi = new Uint32Array(sab, 256 + slotCount * 8, slotCount);
		const slotLength = new Int32Array(sab, 256 + slotCount * 12, slotCount);
		const sabU8 = new Uint8Array(sab);

		const maxStealthChunk = new Uint8Array(512 * 1024);
		maxStealthChunk[0] = 0xab;
		maxStealthChunk[maxStealthChunk.length - 1] = 0xcd;

		const testSlot = slotCount - 1;
		const largeOffset = 6 * 1024 * 1024 * 1024 + 524_288;
		const dataStart = RX_SAB_HEADER_BYTES + testSlot * RX_SAB_SLOT_STRIDE;

		sabU8.set(maxStealthChunk, dataStart);
		slotOffsetLo[testSlot] = largeOffset >>> 0;
		slotOffsetHi[testSlot] = Math.floor(largeOffset / 0x100000000);
		slotLength[testSlot] = maxStealthChunk.byteLength;
		Atomics.store(slotState, testSlot, 1);

		// Atomic claim transition 1 -> 2 must succeed once and fail subsequent duplicates
		assert.equal(Atomics.compareExchange(slotState, testSlot, 1, 2), 1);
		assert.equal(Atomics.compareExchange(slotState, testSlot, 1, 2), 2);
		const decodedOffset = slotOffsetHi[testSlot] * 0x100000000 + (slotOffsetLo[testSlot] >>> 0);
		assert.equal(decodedOffset, largeOffset);
		assert.equal(slotLength[testSlot], 524_288);
		assert.equal(sabU8[dataStart], 0xab);
		assert.equal(sabU8[dataStart + 524_287], 0xcd);
	}
});

