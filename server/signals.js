// Ephemeral ciphertext only: no profile data is written to persistent storage.
export function createSignals() {
  const rooms = new Map();
  const get = (room) =>
    (rooms.get(room) || []).filter((e) => e.expires > Date.now());
  const clear = (room) => rooms.delete(room);
  return {
    get,
    clear,
    put(room, from, payload) {
      const queue = get(room).filter((e) => e.from !== from);
      queue.push({ from, payload, expires: Date.now() + 30000 });
      rooms.set(room, queue);
      const timer = setTimeout(() => {
        const live = get(room);
        if (live.length) rooms.set(room, live);
        else clear(room);
      }, 30001);
      timer.unref?.();
    },
  };
}
