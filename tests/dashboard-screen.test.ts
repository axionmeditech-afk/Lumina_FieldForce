import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import * as refreshTools from '../lib/dashboard-refresh';
import * as time from '../lib/ist-time';

function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function harness() {
  let user = { id: 'A', role: 'employee', name: 'Test A', companyIds: ['office'] };
  let company = { id: 'office', name: 'Test office' }, focused = true, cursor = 0;
  const slots: any[] = [], effects: (() => void)[] = [];
  let status: () => Promise<any> = async () => ({ records: [], active: null });
  let cached: () => Promise<any[]> = async () => [];
  let statusCalls = 0;
  const memo = (make: () => any, deps: any[]) => {
    const index = cursor++, previous = slots[index];
    if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) slots[index] = { deps, value: make() };
    return slots[index].value;
  };
  const hooks = {
    useState: (initial: any) => { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], (value: any) => { slots[index] = typeof value === 'function' ? value(slots[index]) : value; }]; },
    useRef: (initial: any) => { const index = cursor++; return slots[index] ??= { current: initial }; },
    useCallback: (value: any, deps: any[]) => memo(() => value, deps), useMemo: memo,
    useEffect: (work: () => any, deps: any[]) => {
      const index = cursor++, previous = slots[index];
      if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) effects.push(() => {
        previous?.cleanup?.(); slots[index] = { deps, cleanup: work() };
      });
    },
  };
  const adapters: Record<string, any> = {
    react: hooks, 'react-native': { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } },
    'expo-router': { useIsFocused: () => focused }, '@expo/vector-icons': {},
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
    '@/lib/dashboard-refresh': refreshTools, '@/contexts/AuthContext': { useAuth: () => ({ user, company }) },
    '@/contexts/ThemeContext': { useAppTheme: () => ({ colors: {}, isDark: false }) },
    '@/lib/attendance-api': { getAttendanceStatus: () => { statusCalls++; return status(); } },
    '@/lib/attendance-roster': { isSystemAdministratorAccount: () => false }, '@/lib/ist-time': time,
    '@/lib/storage': { getAttendance: () => cached() }, '@/components/AppCanvas': {}, '@/components/DrawerToggleButton': {},
  };
  const source = readFileSync('app/(tabs)/index.tsx', 'utf8').replace(/\r\n/g, '\n');
  const marker = source.indexOf('  return (\n    <AppCanvas>'); assert.ok(marker > 0);
  // Execute the real screen's hooks and asynchronous publication logic, omitting
  // native JSX presentation only. No duplicated data-loading implementation.
  const instrumented = source.slice(0, marker) + '  return {snapshot, error, busy, refresh, hydrateFromCache};\n}\n';
  const module = { exports: {} as any };
  runInNewContext(transformSync(instrumented, { loader: 'tsx', format: 'cjs' }).code,
    { module, exports: module.exports, Date, Error, Promise, console, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
      require: (name: string) => { assert.ok(name in adapters, name); return adapters[name]; } });
  return { render: () => { cursor = 0; const result = module.exports.default(); while (effects.length) effects.shift()!(); return result; },
    switchScope: () => { user = { ...user, id: 'B', name: 'Test B' }; company = { id: 'other', name: 'Other' }; },
    setStatus: (value: typeof status) => { status = value; }, setCache: (value: typeof cached) => { cached = value; },
    blur: () => { focused = false; }, calls: () => statusCalls };
}

test('actual dashboard ignores old account success/error after a new workspace has loaded', async () => {
  for (const failure of [false, true]) {
    const h = harness(), old = deferred<any>(); h.setStatus(() => old.promise);
    const pending = h.render().refresh(true);
    h.switchScope(); h.setStatus(async () => ({ records: [], active: null }));
    assert.equal(h.render().snapshot, null);
    await h.render().refresh(true);
    if (failure) old.reject(Error('old account failed')); else old.resolve({ records: [{ id: 'old-private', companyId: 'office' }], active: null });
    await pending;
    assert.deepEqual([...h.render().snapshot.records], []); assert.equal(h.render().error, '');
    assert.equal(h.render().busy, false);
  }
});
test('actual dashboard late cache cannot replace a newer server response or publish after blur', async () => {
  const h = harness(), oldCache = deferred<any[]>(); h.setCache(() => oldCache.promise);
  const hydration = h.render().hydrateFromCache();
  h.setStatus(async () => ({ records: [{ id: 'server', userId: 'A', companyId: 'office', timestamp: new Date().toISOString(), type: 'checkout' }], active: null }));
  await h.render().refresh(true); oldCache.resolve([]); await hydration;
  assert.equal(h.render().snapshot.records[0].id, 'server');
  h.blur(); h.render(); await h.render().refresh(true); assert.equal(h.calls(), 1);
});
