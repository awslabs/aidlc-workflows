// Preloaded into a tool or hook a case starts (BUN_OPTIONS): its clock runs TEST_MINUTES_LATER minutes ahead, so what
// it writes and what it compares are that much later than the commands before it, with nothing on disk dated back.
const ahead = Number(process.env.TEST_MINUTES_LATER ?? 0) * 60_000;
const now = Date.now.bind(Date);
const later = (): number => now() + ahead;
globalThis.Date = new Proxy(Date, {
  construct: (target, args) => (args.length === 0 ? new target(later()) : Reflect.construct(target, args)),
  apply: () => new Date(later()).toString(),
  get: (target, key) => (key === "now" ? later : Reflect.get(target, key)),
});
