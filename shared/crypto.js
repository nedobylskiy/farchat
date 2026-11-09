import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
export const enc = new TextEncoder();
export const b64 = (a) => {
  let s = "";
  for (const b of new Uint8Array(a)) s += String.fromCharCode(b);
  return btoa(s);
};
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const random = (n = 32) => crypto.getRandomValues(new Uint8Array(n));
export const id = () =>
  b64(random(24)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
export function canonical(x) {
  if (x === null || typeof x !== "object") return JSON.stringify(x);
  if (Array.isArray(x)) return "[" + x.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.keys(x)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + canonical(x[k]))
      .join(",") +
    "}"
  );
}
const bytes = (x) => enc.encode(canonical(x));
export async function identity() {
  const sign = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  const dh = await crypto.subtle.generateKey("X25519", true, ["deriveBits"]);
  const kem = ml_kem768.keygen(),
    pq = ml_dsa65.keygen();
  const pub = {
    sign: b64(await crypto.subtle.exportKey("raw", sign.publicKey)),
    dh: b64(await crypto.subtle.exportKey("raw", dh.publicKey)),
    kem: b64(kem.publicKey),
    pq: b64(pq.publicKey),
  };
  return {
    pub,
    sign: b64(await crypto.subtle.exportKey("pkcs8", sign.privateKey)),
    dh: b64(await crypto.subtle.exportKey("pkcs8", dh.privateKey)),
    kem: b64(kem.secretKey),
    pq: b64(pq.secretKey),
  };
}
export async function fingerprint(pub) {
  return b64(await crypto.subtle.digest("SHA-256", bytes(pub)));
}
export async function sign(who, data) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    unb64(who.sign),
    "Ed25519",
    false,
    ["sign"],
  );
  return {
    ed: b64(await crypto.subtle.sign("Ed25519", key, bytes(data))),
    pq: b64(ml_dsa65.sign(bytes(data), unb64(who.pq))),
  };
}
export async function verify(pub, data, sig) {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      unb64(pub.sign),
      "Ed25519",
      false,
      ["verify"],
    );
    return (
      (await crypto.subtle.verify(
        "Ed25519",
        key,
        unb64(sig.ed),
        bytes(data),
      )) && ml_dsa65.verify(unb64(sig.pq), bytes(data), unb64(pub.pq))
    );
  } catch {
    return false;
  }
}
export async function encrypt(key, value, context) {
  const nonce = random(12),
    k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [
      "encrypt",
    ]);
  return {
    nonce: b64(nonce),
    cipher: b64(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: bytes(context) },
        k,
        bytes(value),
      ),
    ),
  };
}
export async function decrypt(key, box, context) {
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, [
    "decrypt",
  ]);
  return JSON.parse(
    new TextDecoder().decode(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: unb64(box.nonce),
          additionalData: bytes(context),
        },
        k,
        unb64(box.cipher),
      ),
    ),
  );
}
async function derive(dh, pq, context) {
  const input = new Uint8Array(dh.byteLength + pq.length);
  input.set(new Uint8Array(dh));
  input.set(pq, dh.byteLength);
  const k = await crypto.subtle.importKey("raw", input, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: enc.encode("farchat-hybrid-v1"),
        info: bytes(context),
      },
      k,
      256,
    ),
  );
}
export async function wrap(pub, key, context) {
  const ep = await crypto.subtle.generateKey("X25519", true, ["deriveBits"]);
  const remote = await crypto.subtle.importKey(
    "raw",
    unb64(pub.dh),
    "X25519",
    false,
    [],
  );
  const dh = await crypto.subtle.deriveBits(
    { name: "X25519", public: remote },
    ep.privateKey,
    256,
  );
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(unb64(pub.kem));
  const box = await encrypt(
    await derive(dh, sharedSecret, context),
    b64(key),
    context,
  );
  return {
    ...box,
    ep: b64(await crypto.subtle.exportKey("raw", ep.publicKey)),
    kem: b64(cipherText),
  };
}
export async function unwrap(who, box, context) {
  const own = await crypto.subtle.importKey(
    "pkcs8",
    unb64(who.dh),
    "X25519",
    false,
    ["deriveBits"],
  );
  const ep = await crypto.subtle.importKey(
    "raw",
    unb64(box.ep),
    "X25519",
    false,
    [],
  );
  const dh = await crypto.subtle.deriveBits(
    { name: "X25519", public: ep },
    own,
    256,
  );
  return unb64(
    await decrypt(
      await derive(
        dh,
        ml_kem768.decapsulate(unb64(box.kem), unb64(who.kem)),
        context,
      ),
      box,
      context,
    ),
  );
}
export async function passwordKey(password, salt) {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 },
      k,
      256,
    ),
  );
}
export const requestData = (method, path, body, account, time, nonce) => ({
  v: 1,
  method,
  path,
  body,
  account,
  time,
  nonce,
});
