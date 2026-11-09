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
export async function put(value) {
  const d = await db;
  return new Promise((resolve, reject) => {
    const t = d.transaction("vault", "readwrite");
    t.objectStore("vault").put(value, "identity");
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}
