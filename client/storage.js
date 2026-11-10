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
