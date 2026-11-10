import { h } from "preact";
import htm from "htm";
const html = htm.bind(h);
export function seedHash(seed) {
  let hash = 2166136261;
  for (const char of seed) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
export function roomTitle(id, room) {
  if (room.sharedTitle?.title) return room.sharedTitle.title;
  if (room.title) return room.title;
  const hash = seedHash(id);
  const adjectives = [
    "Quiet",
    "Golden",
    "Hidden",
    "Silver",
    "Little",
    "Velvet",
    "Amber",
    "Secret",
    "Blue",
    "Sunny",
    "Misty",
    "Wild",
    "Lunar",
    "Green",
    "Soft",
    "Bright",
  ];
  const nouns = [
    "Harbor",
    "Garden",
    "Circle",
    "Meadow",
    "Forest",
    "Corner",
    "Valley",
    "Orchard",
    "Studio",
    "Island",
    "Terrace",
    "River",
    "Lounge",
    "Grove",
    "Haven",
    "Cabin",
  ];
  return adjectives[hash % 16] + " " + nouns[(hash >>> 8) % 16];
}
// Room fingerprints are independently random, so generated names are stable,
// random-looking and unrelated between rooms. They are not identity proofs.
export function memberName(fingerprint) {
  const hash = seedHash(fingerprint);
  const adjectives = [
    "Smiley",
    "Happy",
    "Gentle",
    "Brave",
    "Curious",
    "Sunny",
    "Sleepy",
    "Clever",
    "Cozy",
    "Merry",
    "Quiet",
    "Lively",
    "Friendly",
    "Lucky",
    "Playful",
    "Swift",
    "Calm",
    "Jolly",
    "Kind",
    "Bright",
    "Dreamy",
    "Bouncy",
    "Daring",
    "Witty",
    "Cheerful",
    "Mellow",
    "Nimble",
    "Peppy",
    "Shy",
    "Silly",
    "Snuggly",
    "Sparkly",
  ];
  const animals = [
    "Elephant",
    "Otter",
    "Panda",
    "Fox",
    "Penguin",
    "Koala",
    "Dolphin",
    "Owl",
    "Badger",
    "Tiger",
    "Rabbit",
    "Lynx",
    "Seal",
    "Hedgehog",
    "Sparrow",
    "Giraffe",
    "Alpaca",
    "Robin",
    "Turtle",
    "Capybara",
    "Lemur",
    "Falcon",
    "Deer",
    "Raccoon",
    "Bear",
    "Wombat",
    "Squirrel",
    "Gecko",
    "Puffin",
    "Meerkat",
    "Pelican",
    "Platypus",
  ];
  return (
    adjectives[hash % adjectives.length] +
    " " +
    animals[(hash >>> 10) % animals.length]
  );
}
export function Avatar({ seed, small = false }) {
  let hash = seedHash(seed);
  const palettes = [
    ["#213f45", "#60b6b2", "#b9e4d7"],
    ["#483b51", "#b692ce", "#f0ccbe"],
    ["#423b2b", "#d8ac63", "#f3ddaf"],
    ["#293e54", "#78aad7", "#c7e4f0"],
    ["#3f3540", "#d48e98", "#eed1c9"],
    ["#354630", "#9fbd78", "#dfecad"],
  ];
  const colors = palettes[hash % palettes.length];
  const cells = [];
  for (let y = 0; y < 5; y++)
    for (let x = 0; x < 3; x++) {
      hash ^= hash << 13;
      hash ^= hash >>> 17;
      hash ^= hash << 5;
      const value = hash >>> 0;
      if (value % 3 === 0) continue;
      for (const column of x === 2 ? [x] : [x, 4 - x])
        cells.push(
          html`<rect
            x=${5 + column * 6}
            y=${5 + y * 6}
            width="6"
            height="6"
            rx="1"
            fill=${colors[1 + (value % 2)]}
          />`,
        );
    }
  return html`<svg
    class=${small ? "avatar avatar-small" : "avatar"}
    viewBox="0 0 40 40"
    aria-hidden="true"
  >
    <rect width="40" height="40" fill=${colors[0]} />
    ${cells}
  </svg>`;
}
const paths = {
  back: "m14 6-6 6 6 6",
  menu: "M4 6h16M4 12h16M4 18h16",
  search: "m20 20-5-5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
  plus: "M12 5v14M5 12h14",
  link: "m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 1 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0",
  lock: "M5 10h14v11H5zM8 10V6a4 4 0 0 1 8 0v4",
  send: "m4 4 17 8-17 8 3-8-3-8Zm3 8h14",
  sticker: "M4 3h16v11l-7 7H4V3Zm9 18v-7h7M8 8h.01M15 8h.01M8 11c2 2 5 2 7 0",
  reply: "m9 10-5 4 5 4m-5-4h9a7 7 0 0 1 7 7V9a5 5 0 0 0-5-5H9",
  mic: "M9 4a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0V4ZM5 10v1a7 7 0 0 0 14 0v-1M12 18v4m-4 0h8",
  stop: "M6 6h12v12H6Z",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
  attach: "m8 13 7-7a3 3 0 0 1 4 4L9 20a5 5 0 0 1-7-7L12 3",
  close: "m6 6 12 12M6 18 18 6",
  shield: "M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6l-8-3Zm-4 9 3 3 5-6",
  edit: "m15 4 5 5M4 20l2-6L17 3l4 4L10 18l-6 2Z",
  rotate: "M20 11a8 8 0 1 0-2 7M20 4v7h-7",
  down: "m6 9 6 6 6-6",
  check: "m5 12 4 4L19 6",
  download: "M12 3v12m-5-5 5 5 5-5M5 17v4h14v-4",
  chat: "M4 4h16v12H9l-5 4V4Z",
  users:
    "M16 21v-3a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v3m20 0v-3a4 4 0 0 0-3-4M13 3a4 4 0 0 1 0 8M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  info: "M12 11v6m0-10v1M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
};
export function Icon({ name }) {
  return html`<svg
    class="icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d=${paths[name] || paths.chat} />
  </svg>`;
}
