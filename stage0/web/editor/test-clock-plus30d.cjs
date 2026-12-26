'use strict';

// Preload with node --require for the expiry regression suite only.
const RealDate = Date;
const now = () => RealDate.now() + 30 * 86400000;
globalThis.Date = new Proxy(RealDate, {
  apply: () => new RealDate(now()).toString(),
  construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
  get: (target, prop, receiver) => prop === 'now' ? now : Reflect.get(target, prop, receiver),
});
