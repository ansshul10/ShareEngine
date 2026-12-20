import type { DeviceKind } from "$lib/proto/index.js";

export interface DeviceIdentity {
  deviceId: string;
  pubKey: string;
  alg: "Ed25519" | "ECDSA";
  privateKey: CryptoKey;
}

const DB_NAME = "shareengine-db";
const STORE_NAME = "identity";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db: IDBDatabase, key: string, val: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const req = tx.objectStore(STORE_NAME).put(val, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function randomDeviceId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function generateSigningPair(): Promise<{
  alg: "Ed25519" | "ECDSA";
  publicKey: CryptoKey;
  privateKey: CryptoKey;
}> {
  try {
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    return { alg: "Ed25519", publicKey: kp.publicKey, privateKey: kp.privateKey };
  } catch {
    const kp = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign", "verify"],
    );
    return { alg: "ECDSA", publicKey: kp.publicKey, privateKey: kp.privateKey };
  }
}

export async function getOrCreateIdentity(): Promise<DeviceIdentity> {
  const db = await openDb();
  try {
    const stored = await idbGet<{
      deviceId: string;
      pubKey: string;
      alg: "Ed25519" | "ECDSA";
      privateKey: CryptoKey;
    }>(db, "self");
    if (stored?.deviceId && stored?.pubKey && stored?.privateKey) {
      return stored;
    }

    const deviceId = randomDeviceId();
    const pair = await generateSigningPair();
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const pubKey = JSON.stringify({ alg: pair.alg, jwk });
    const record: DeviceIdentity = {
      deviceId,
      pubKey,
      alg: pair.alg,
      privateKey: pair.privateKey,
    };
    await idbPut(db, "self", record);
    return record;
  } finally {
    db.close();
  }
}

export function detectDeviceKind(): DeviceKind {
  const ua = navigator.userAgent;
  if (/iPad|Tablet/i.test(ua)) return "tablet";
  if (/Mobi|Android|iPhone/i.test(ua)) return "mobile";
  return "desktop";
}

export function detectBrowserName(): string {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return "Edge";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Chrome\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "Browser";
}

export async function signText(identity: DeviceIdentity, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const algParams =
    identity.alg === "Ed25519"
      ? { name: "Ed25519" }
      : { name: "ECDSA", hash: "SHA-256" };
  const sig = await crypto.subtle.sign(algParams, identity.privateKey, bytes);
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

export async function verifyText(
  pubKeyJson: string,
  text: string,
  sigB64: string,
): Promise<boolean> {
  if (!pubKeyJson || !sigB64 || !text) return false;
  try {
    const parsed = JSON.parse(pubKeyJson) as {
      alg: "Ed25519" | "ECDSA";
      jwk: JsonWebKey;
    };
    if (!parsed || !parsed.jwk || (parsed.alg !== "Ed25519" && parsed.alg !== "ECDSA")) {
      return false;
    }
    const importAlg =
      parsed.alg === "Ed25519"
        ? { name: "Ed25519" }
        : { name: "ECDSA", namedCurve: "P-256" };
    const key = await crypto.subtle.importKey("jwk", parsed.jwk, importAlg, false, ["verify"]);
    const verifyAlg =
      parsed.alg === "Ed25519"
        ? { name: "Ed25519" }
        : { name: "ECDSA", hash: "SHA-256" };
    const sigBytes = Uint8Array.from(atob(sigB64), (c) => c.charCodeAt(0));
    const dataBytes = new TextEncoder().encode(text);
    return await crypto.subtle.verify(verifyAlg, key, sigBytes, dataBytes);
  } catch {
    return false;
  }
}

export async function generateEphemeralIdentity(
  forceEcdsaFallback = false,
): Promise<DeviceIdentity> {
  const deviceId = randomDeviceId();
  let pair: { alg: "Ed25519" | "ECDSA"; publicKey: CryptoKey; privateKey: CryptoKey };
  if (forceEcdsaFallback) {
    const kp = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign", "verify"],
    );
    pair = { alg: "ECDSA", publicKey: kp.publicKey, privateKey: kp.privateKey };
  } else {
    pair = await generateSigningPair();
  }
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    deviceId,
    pubKey: JSON.stringify({ alg: pair.alg, jwk }),
    alg: pair.alg,
    privateKey: pair.privateKey,
  };
}

export function extractSdpFingerprints(sdp: string): string {
  return sdp
    .split(/\r?\n/)
    .filter((line) => line.startsWith("a=fingerprint:"))
    .map((line) => line.trim())
    .sort()
    .join("\n");
}
