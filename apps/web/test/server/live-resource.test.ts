import { expect, test } from "bun:test";
import { createLiveResource } from "../../src/server/live-resource.ts";

const deferred = <T>() => Promise.withResolvers<T>();

test("idle resources discard values, but concurrent readers share one load", async () => {
  const loads: ReturnType<typeof deferred<object>>[] = [];
  const resource = createLiveResource(() => {
    const load = deferred<object>(); loads.push(load); return load.promise;
  }, () => [], error => { throw error; }, true);
  try {
    const first = resource.read(), second = resource.read();
    expect(loads).toHaveLength(1);
    const value = {};
    loads[0].resolve(value);
    expect(await first).toBe(value);
    expect(await second).toBe(value);
    expect(loads).toHaveLength(1);
    const third = resource.read();
    expect(loads).toHaveLength(2);
    const next = {};
    loads[1].resolve(next);
    expect(await third).toBe(next);
  } finally { resource.dispose(); }
});

test("idle invalidation discards an in-flight stale read", async () => {
  const loads: ReturnType<typeof deferred<number>>[] = [];
  const resource = createLiveResource(() => {
    const load = deferred<number>(); loads.push(load); return load.promise;
  }, () => [], error => { throw error; }, true);
  try {
    const read = resource.read();
    resource.invalidate();
    loads[0].resolve(1);
    await Promise.resolve();
    expect(loads).toHaveLength(2);
    loads[1].resolve(2);
    expect(await read).toBe(2);
  } finally { resource.dispose(); }
});

test("subscriptions retain state until the final unsubscribe, and disposal fences invalidation", async () => {
  let reads = 0;
  const resource = createLiveResource(async () => ++reads, () => [], error => { throw error; }, true);
  const first = await resource.subscribe(() => {});
  const second = await resource.subscribe(() => {});
  expect(await resource.read()).toBe(1);
  first.unsubscribe(); first.unsubscribe();
  expect(await resource.read()).toBe(1);
  second.unsubscribe();
  expect(await resource.read()).toBe(2);
  const final = await resource.subscribe(() => {});
  resource.dispose();
  expect(() => resource.invalidate()).not.toThrow();
  final.unsubscribe();
  await expect(resource.read()).rejects.toThrow("disposed");
});

test("failed idle loads and subscriptions can be retried", async () => {
  let reads = 0;
  const resource = createLiveResource(async () => {
    if (++reads === 1) throw new Error("load failed");
    return reads;
  }, () => [], error => { throw error; }, true);
  try {
    await expect(resource.subscribe(() => {})).rejects.toThrow("load failed");
    const subscription = await resource.subscribe(() => {});
    expect(await resource.read()).toBe(2);
    subscription.unsubscribe();
    expect(await resource.read()).toBe(3);
  } finally { resource.dispose(); }
});
