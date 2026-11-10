const db = new Promise((resolve, reject) => {
  const r = indexedDB.open("farchat", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("vault");
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
export async function get() {
  const d = await db;
  return new Promise((resolve, reject) => {
    const r = d.transaction("vault").objectStore("vault").get("identity");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export async function put(value, expectedSalt, expectedNonce = null) {
  const d = await db;
  return new Promise((resolve, reject) => {
    let conflict;
    const t = d.transaction("vault", "readwrite");
    const store = t.objectStore("vault");
    const read = store.get("identity");
    read.onsuccess = () => {
      if ((read.result?.salt ?? null) !== expectedSalt)
        conflict = "VAULT_REPLACED";
      else if ((read.result?.box?.nonce ?? null) !== expectedNonce)
        conflict = "VAULT_CONFLICT";
      if (conflict) {
        t.abort();
        return;
      }
      if (read.result?.salt !== value.salt) store.delete("device-unlock");
      store.put(value, "identity");
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () =>
      reject(
        Object.assign(
          Error("The local vault changed in another tab. Reload to continue."),
          { code: conflict },
        ),
      );
  });
}

export async function reset() {
  const d = await db;
  await new Promise((resolve, reject) => {
    const t = d.transaction("vault", "readwrite");
    t.objectStore("vault").clear();
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () =>
      reject(t.error || Error("Unable to reset the local vault."));
  });
}

export async function getDeviceUnlock() {
  const d = await db;
  return new Promise((resolve, reject) => {
    const request = d
      .transaction("vault")
      .objectStore("vault")
      .get("device-unlock");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
export async function setDeviceUnlock(value, expectedSalt) {
  const d = await db;
  return new Promise((resolve, reject) => {
    const transaction = d.transaction("vault", "readwrite"),
      store = transaction.objectStore("vault");
    const request = store.get("identity");
    request.onsuccess = () => {
      if (!request.result || request.result.salt !== expectedSalt) {
        transaction.abort();
        return;
      }
      if (value) store.put(value, "device-unlock");
      else store.delete("device-unlock");
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () =>
      reject(
        Error("The account changed in another window. Reload to continue."),
      );
  });
}
