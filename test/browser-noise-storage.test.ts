/**
 * Where a web page keeps this client's Noise secrets.
 *
 * Until this change the browser build wrote the static private key, and the
 * pre-shared keys derived from the password, to `localStorage`: readable by
 * any script on the page's origin for as long as the browser kept them. Now
 * they live in `sessionStorage` unless the page chooses otherwise
 * (`setNoiseKeyPersistence`), an entry an older version left in `localStorage`
 * is moved out of it on the first read, and the hub pins -- public keys --
 * stay where they were.
 *
 * The browser platform module is loaded here as Node loads any module, with
 * two fake stores standing for the browser's. Each `openPage()` loads a fresh
 * copy of the module, which is what a page load is: the module's memory is
 * new, the stores are not. Nothing here connects to a hub: what a hub makes of
 * a key it has not pinned is `test/noise-key-folder.test.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { noiseKeyPersistence, setNoiseKeyPersistence } from "../src/index.js";

type BrowserPlatform = typeof import("../src/platform/browser.js");

/** The three names `setNoiseKeyPersistence` takes. */
type Mode = Parameters<BrowserPlatform["setNoiseKeyPersistence"]>[0];

const DIR = "thalovant:noise";
const KEY_FILE = "noise_key";
const PSK_FILE = "noise_psks.json";
const PINS_FILE = "noise_pins.json";
const KEY_ENTRY = `${DIR}:${KEY_FILE}`;
const PSK_ENTRY = `${DIR}:${PSK_FILE}`;
const PINS_ENTRY = `${DIR}:${PINS_FILE}`;

/** Made up: 32 bytes of hex, as the SDK writes its key. */
const KEY = "a1".repeat(32);
const OTHER_KEY = "b2".repeat(32);
const PSKS = `${JSON.stringify({ "hub-node": "c3".repeat(32) })}\n`;
const PINS = `${JSON.stringify({ "hub-node": "d4".repeat(32) })}\n`;

/** A browser store: `localStorage` or `sessionStorage`. */
class FakeStorage {
  private readonly items = new Map<string, string>();
  /** Every call throws, as in a browser with site data blocked. */
  blocked = false;

  private touch(): void {
    if (this.blocked) throw new Error("The operation is insecure.");
  }
  get length(): number {
    return this.items.size;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    this.touch();
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.touch();
    this.items.set(key, String(value));
  }
  removeItem(key: string): void {
    this.touch();
    this.items.delete(key);
  }
  clear(): void {
    this.items.clear();
  }
  /** What the store holds, by entry name. */
  entries(): Record<string, string> {
    return Object.fromEntries([...this.items.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }
}

interface Browser {
  local: FakeStorage;
  session: FakeStorage;
  /** Close the tab and open a new one: `sessionStorage` starts empty, `localStorage` is kept. */
  newTab(): void;
  /** Another browser altogether: both stores empty, or none at all (`stores: false`). */
  reset(options?: { stores?: boolean }): void;
}

function install(name: "localStorage" | "sessionStorage", value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

/** Give this process a browser's two stores until the test ends. Call it once in a test. */
function browser(t: test.TestContext): Browser {
  const names = ["localStorage", "sessionStorage"] as const;
  const before = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  t.after(() => {
    names.forEach((name, index) => {
      const descriptor = before[index];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  });
  const state: Browser = {
    local: new FakeStorage(),
    session: new FakeStorage(),
    newTab() {
      state.session = new FakeStorage();
      install("sessionStorage", state.session);
    },
    reset(options = {}) {
      state.local = new FakeStorage();
      state.session = new FakeStorage();
      install("localStorage", options.stores === false ? undefined : state.local);
      install("sessionStorage", options.stores === false ? undefined : state.session);
    },
  };
  state.reset();
  return state;
}

let pages = 0;

/** A page load: a fresh copy of the browser platform module, with nothing in its memory. */
async function openPage(mode?: Mode): Promise<BrowserPlatform> {
  pages += 1;
  const address = new URL(`../src/platform/browser.js?page=${pages}`, import.meta.url).href;
  const page = (await import(address)) as BrowserPlatform;
  if (mode) page.setNoiseKeyPersistence(mode);
  return page;
}

/** What `loadOrCreateNoiseKey` does with the platform: read the key, or make one and write it. */
async function keyOf(page: BrowserPlatform, fresh: string): Promise<string> {
  const stored = await page.readNoiseState(DIR, KEY_FILE);
  if (stored !== undefined) return stored;
  await page.writeNoiseState(DIR, KEY_FILE, fresh);
  return fresh;
}

test("by default the key and the pre-shared keys are kept for the tab, and never in localStorage", async (t) => {
  const { local, session } = browser(t);
  const page = await openPage();
  assert.equal(page.noiseKeyPersistence(), "session");
  assert.equal(page.noiseStateDir(), DIR);
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), undefined);

  assert.equal(await keyOf(page, KEY), KEY);
  await page.writeNoiseState(DIR, PSK_FILE, PSKS);
  await page.writeNoiseState(DIR, PINS_FILE, PINS);

  assert.deepEqual(session.entries(), { [KEY_ENTRY]: KEY, [PSK_ENTRY]: PSKS });
  // The hub pins are public keys: they stay, and nothing else is there.
  assert.deepEqual(local.entries(), { [PINS_ENTRY]: PINS });
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.equal(await page.readNoiseState(DIR, PSK_FILE), PSKS);
  assert.equal(await page.readNoiseState(DIR, PINS_FILE), PINS);
});

test("a reload keeps the key; a new tab does not, and still knows the hub's pin", async (t) => {
  const tab = browser(t);
  assert.equal(await keyOf(await openPage(), KEY), KEY);
  await (await openPage()).writeNoiseState(DIR, PINS_FILE, PINS);

  const reloaded = await openPage();
  assert.equal(await keyOf(reloaded, OTHER_KEY), KEY, "a reload made a new key");

  tab.newTab();
  const next = await openPage();
  assert.equal(await next.readNoiseState(DIR, KEY_FILE), undefined);
  assert.equal(await next.readNoiseState(DIR, PSK_FILE), undefined);
  // The client makes a new key, which its hub refuses until it is paired
  // again; the pin that says which hub it trusted is still there.
  assert.equal(await keyOf(next, OTHER_KEY), OTHER_KEY);
  assert.equal(await next.readNoiseState(DIR, PINS_FILE), PINS);
  assert.deepEqual(tab.local.entries(), { [PINS_ENTRY]: PINS });
});

test("a key an older version left in localStorage is moved out of it on the first read", async (t) => {
  const { local, session } = browser(t);
  local.setItem(KEY_ENTRY, KEY);
  local.setItem(PSK_ENTRY, PSKS);
  local.setItem(PINS_ENTRY, PINS);

  const page = await openPage();
  // The key the hub pinned goes on working in this tab.
  assert.equal(await keyOf(page, OTHER_KEY), KEY);
  assert.equal(await page.readNoiseState(DIR, PSK_FILE), PSKS);
  assert.deepEqual(local.entries(), { [PINS_ENTRY]: PINS });
  assert.deepEqual(session.entries(), { [KEY_ENTRY]: KEY, [PSK_ENTRY]: PSKS });
  // And after a reload.
  assert.equal(await keyOf(await openPage(), OTHER_KEY), KEY);
  assert.deepEqual(local.entries(), { [PINS_ENTRY]: PINS });
});

test("an old entry that is not a key is removed and not handed on: a new key, never an error", async (t) => {
  const tab = browser(t);
  for (const broken of ["", "not-a-key", KEY.slice(2), `${KEY}00`, "{}"]) {
    for (const mode of ["session", "memory"] as const) {
      tab.reset();
      tab.local.setItem(KEY_ENTRY, broken);
      const page = await openPage(mode);
      assert.equal(await page.readNoiseState(DIR, KEY_FILE), undefined, `${mode}: ${JSON.stringify(broken)}`);
      assert.deepEqual(tab.local.entries(), {});
      assert.deepEqual(tab.session.entries(), {});
      assert.equal(await keyOf(page, OTHER_KEY), OTHER_KEY);
    }
  }
});

test("the key this tab already has wins over one another tab left in localStorage", async (t) => {
  const { local, session } = browser(t);
  const page = await openPage();
  assert.equal(await keyOf(page, KEY), KEY);
  local.setItem(KEY_ENTRY, OTHER_KEY);
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.deepEqual(local.entries(), {});
  assert.deepEqual(session.entries(), { [KEY_ENTRY]: KEY });
});

test('"memory" keeps the secrets in no store: they end with the page', async (t) => {
  const { local, session } = browser(t);
  const page = await openPage("memory");
  assert.equal(page.noiseKeyPersistence(), "memory");
  assert.equal(await keyOf(page, KEY), KEY);
  await page.writeNoiseState(DIR, PSK_FILE, PSKS);
  await page.writeNoiseState(DIR, PINS_FILE, PINS);
  assert.deepEqual(session.entries(), {});
  assert.deepEqual(local.entries(), { [PINS_ENTRY]: PINS });
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.equal(await page.readNoiseState(DIR, PSK_FILE), PSKS);

  const reloaded = await openPage("memory");
  assert.equal(await reloaded.readNoiseState(DIR, KEY_FILE), undefined);
  assert.equal(await reloaded.readNoiseState(DIR, PSK_FILE), undefined);
});

test('"memory" takes an old entry out of both stores and uses it for this page only', async (t) => {
  const { local, session } = browser(t);
  local.setItem(KEY_ENTRY, KEY);
  session.setItem(PSK_ENTRY, PSKS);
  const page = await openPage("memory");
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.equal(await page.readNoiseState(DIR, PSK_FILE), PSKS);
  assert.deepEqual(local.entries(), {});
  assert.deepEqual(session.entries(), {});
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.equal(await (await openPage("memory")).readNoiseState(DIR, KEY_FILE), undefined);
});

test('"persistent" is the old behaviour: localStorage, kept across tabs, an old entry left in place', async (t) => {
  const tab = browser(t);
  tab.local.setItem(KEY_ENTRY, KEY);
  const page = await openPage("persistent");
  assert.equal(page.noiseKeyPersistence(), "persistent");
  assert.equal(await keyOf(page, OTHER_KEY), KEY);
  await page.writeNoiseState(DIR, PSK_FILE, PSKS);
  assert.deepEqual(tab.local.entries(), { [KEY_ENTRY]: KEY, [PSK_ENTRY]: PSKS });
  assert.deepEqual(tab.session.entries(), {});

  tab.newTab();
  const next = await openPage("persistent");
  assert.equal(await keyOf(next, OTHER_KEY), KEY);
  assert.equal(await next.readNoiseState(DIR, PSK_FILE), PSKS);

  // A new key written under it lands there too.
  await next.writeNoiseState(DIR, KEY_FILE, OTHER_KEY);
  assert.equal(tab.local.getItem(KEY_ENTRY), OTHER_KEY);
  assert.deepEqual(tab.session.entries(), {});
});

test('"persistent" leaves no second copy of a key in sessionStorage', async (t) => {
  const { local, session } = browser(t);
  local.setItem(KEY_ENTRY, KEY);
  session.setItem(KEY_ENTRY, OTHER_KEY);
  const page = await openPage("persistent");
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.deepEqual(local.entries(), { [KEY_ENTRY]: KEY });
  assert.deepEqual(session.entries(), {});
});

test("changing the setting moves the key: it is only ever in one store", async (t) => {
  const { local, session } = browser(t);
  const page = await openPage();
  assert.equal(await keyOf(page, KEY), KEY);
  assert.deepEqual(session.entries(), { [KEY_ENTRY]: KEY });

  page.setNoiseKeyPersistence("persistent");
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.deepEqual(local.entries(), { [KEY_ENTRY]: KEY });
  assert.deepEqual(session.entries(), {});

  page.setNoiseKeyPersistence("session");
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.deepEqual(local.entries(), {});
  assert.deepEqual(session.entries(), { [KEY_ENTRY]: KEY });

  page.setNoiseKeyPersistence("memory");
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
  assert.deepEqual(local.entries(), {});
  assert.deepEqual(session.entries(), {});
  assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY);
});

test("stores that throw, or are not there, fall back to memory and never fail a connect", async (t) => {
  const tab = browser(t);
  for (const mode of ["session", "memory", "persistent"] as const) {
    tab.reset();
    tab.local.blocked = true;
    tab.session.blocked = true;
    const page = await openPage(mode);
    assert.equal(await page.readNoiseState(DIR, KEY_FILE), undefined, mode);
    assert.equal(await keyOf(page, KEY), KEY, mode);
    await page.writeNoiseState(DIR, PINS_FILE, PINS);
    assert.equal(await page.readNoiseState(DIR, KEY_FILE), KEY, mode);
    assert.equal(await page.readNoiseState(DIR, PINS_FILE), PINS, mode);

    tab.reset({ stores: false });
    const bare = await openPage(mode);
    assert.equal(await keyOf(bare, OTHER_KEY), OTHER_KEY, mode);
    assert.equal(await bare.readNoiseState(DIR, KEY_FILE), OTHER_KEY, mode);
  }
});

test("only the three names are a setting, in a page and in Node", async (t) => {
  browser(t);
  const page = await openPage();
  for (const wrong of ["", "local", "localStorage", "Persistent", "persist", undefined, null, true, 1]) {
    assert.throws(() => page.setNoiseKeyPersistence(wrong as unknown as Mode), RangeError, String(wrong));
    assert.throws(() => setNoiseKeyPersistence(wrong as unknown as Mode), RangeError, String(wrong));
  }
  assert.equal(page.noiseKeyPersistence(), "session", "a refused value changed the setting");
  // Node takes the names so that shared code can call it, and keeps its file.
  for (const mode of ["session", "memory", "persistent"] as const) {
    setNoiseKeyPersistence(mode);
    assert.equal(noiseKeyPersistence(), "persistent");
  }
});
