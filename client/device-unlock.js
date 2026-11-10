import * as C from "../shared/crypto.js";
const url64 = (value) =>
  C.b64(value).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const context = (record) => ({
  v: 1,
  purpose: "farchat-device-unlock",
  origin: location.origin,
  credential: record.credential,
  salt: record.salt,
});
export async function deviceUnlockAvailable() {
  try {
    if (
      !isSecureContext ||
      !globalThis.PublicKeyCredential ||
      !navigator.credentials?.create ||
      !navigator.credentials?.get
    )
      return false;
    if (
      !(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())
    )
      return false;
    const capabilities = await PublicKeyCredential.getClientCapabilities?.();
    return capabilities?.["extension:prf"] !== false;
  } catch {
    return false;
  }
}
async function wrappingKey(record, challenge) {
  const credential = await navigator.credentials.get({
    publicKey: {
      challenge,
      rpId: location.hostname,
      timeout: 60000,
      allowCredentials: [
        { type: "public-key", id: C.unb64(record.credential) },
      ],
      userVerification: "required",
      extensions: { prf: { eval: { first: C.unb64(record.input) } } },
    },
  });
  if (!credential || C.b64(credential.rawId) !== record.credential)
    throw Error("The expected device passkey was not returned.");
  const client = JSON.parse(
    new TextDecoder().decode(credential.response.clientDataJSON),
  );
  const auth = new Uint8Array(credential.response.authenticatorData);
  const rpHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", C.enc.encode(location.hostname)),
  );
  if (
    client.type !== "webauthn.get" ||
    client.challenge !== url64(challenge) ||
    client.origin !== location.origin ||
    client.crossOrigin === true ||
    auth.length < 37 ||
    !(auth[32] & 1) ||
    !(auth[32] & 4) ||
    !rpHash.every((byte, index) => auth[index] === byte)
  )
    throw Error("Device user verification failed. Use your password.");
  const result = credential.getClientExtensionResults()?.prf?.results?.first;
  if (!result || result.byteLength !== 32)
    throw Error(
      "This passkey cannot encrypt device access (WebAuthn PRF is unavailable). Use your password.",
    );
  const material = await crypto.subtle.importKey("raw", result, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: C.unb64(record.input),
        info: C.enc.encode(C.canonical(context(record))),
      },
      material,
      256,
    ),
  );
}
export async function enableDeviceUnlock(vaultKey, salt) {
  if (!(await deviceUnlockAvailable()))
    throw Error(
      "Encrypted device unlock is not supported by this browser or device.",
    );
  try {
    const input = C.random();
    const credential = await navigator.credentials.create({
      publicKey: {
        challenge: C.random(),
        rp: { id: location.hostname, name: "FarChat" },
        user: {
          id: C.random(),
          name: "farchat-" + C.id(),
          displayName: "FarChat on this device",
        },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          residentKey: "required",
          userVerification: "required",
        },
        attestation: "none",
        timeout: 60000,
        extensions: { prf: { eval: { first: input } } },
      },
    });
    if (!credential?.getClientExtensionResults()?.prf?.enabled)
      throw Error(
        "This passkey cannot encrypt device access (WebAuthn PRF is unavailable). Use your password.",
      );
    const record = {
      v: 1,
      credential: C.b64(credential.rawId),
      input: C.b64(input),
      salt,
    };
    const key = await wrappingKey(record, C.random());
    record.box = await C.encrypt(
      key,
      { key: C.b64(vaultKey) },
      context(record),
    );
    return record;
  } catch (error) {
    if (["NotAllowedError", "AbortError"].includes(error.name))
      throw Error(
        "Device unlock setup was cancelled. Your password still works.",
      );
    throw error;
  }
}
export async function openDeviceUnlock(record, salt) {
  if (!record || record.v !== 1 || record.salt !== salt)
    throw Error("Device unlock belongs to another account. Use your password.");
  try {
    const key = await wrappingKey(record, C.random());
    const value = await C.decrypt(key, record.box, context(record));
    const vaultKey = C.unb64(value.key);
    if (vaultKey.length !== 32) throw Error();
    return vaultKey;
  } catch (error) {
    if (["NotAllowedError", "AbortError"].includes(error.name))
      throw Error(
        "Device verification was cancelled. You can try again or use your password.",
      );
    throw Error(
      "Unable to unlock with this device passkey. Use your password. " +
        (error.message || ""),
    );
  }
}
