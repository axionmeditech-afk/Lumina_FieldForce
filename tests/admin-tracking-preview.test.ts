import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { deriveLiveTrackingStatus, trackingRuntimeWarning } from '../lib/field-tracking/live-health';
import { nodes } from './helpers/screen-harness';

const module = { exports: {} as any };
runInNewContext(transformSync(readFileSync('lib/field-tracking/admin/AdminScreen.tsx', 'utf8') + '\nmodule.exports.fixturePreview = LiveKpiPreview;', {
  loader: 'tsx', format: 'cjs', jsx: 'transform',
}).code, {
  module, exports: module.exports, Date,
  require: (name: string) => name === 'react' ? { createElement: (type:any, props:any, ...children:any[]) => ({ type, props: props || {}, children }), Fragment: 'Fragment' }
    : name === 'react-native' ? { StyleSheet: { create: (styles:any) => styles }, View: 'View', Text: 'Text', ActivityIndicator: 'Loading' }
      : name === '../live-health' ? { deriveLiveTrackingStatus, trackingRuntimeWarning } : {},
});
const now = Date.parse('2026-12-02T05:00:00Z');
const render = (employee:any, viewingLive = true) => nodes(module.exports.fixturePreview({ employee, viewingLive, loading: false, unavailable: true, currentTime: now }));
const card = (tree:any[], label:string) => tree.find(node => node.props.label === label)?.props.value;

test('a roster record alone cannot make the loading/error preview claim live GPS or active tracking', () => {
  const tree = render({ attendanceActive: false, capturedAt: new Date(0).toISOString() });
  assert.equal(card(tree, 'Last GPS'), 'Not received');
  assert.equal(card(tree, 'Tracking'), 'Not checked in');
  const stale = render({ attendanceActive: true, trackingActive: true, trackingEnabled: true, status: 'stale', capturedAt: '2026-12-02T03:00:00Z' });
  assert.equal(card(stale, 'Last GPS'), '2h 0m ago');
  assert.equal(card(stale, 'Tracking'), 'GPS offline');
  assert.equal(card(render({ attendanceActive: true, trackingEnabled: false }), 'Tracking'), 'Off by admin');
  assert.equal(card(render({ attendanceActive: true, trackingEnabled: true, runtimeError: 'fixture interruption' }), 'Tracking'), 'Tracking interrupted');
});

test('historical loading/error preview does not show the employee current GPS metrics as selected-day evidence', () => {
  const tree = render({ attendanceActive: true, status: 'live', speed: 12, accuracy: 4, capturedAt: new Date(now).toISOString() }, false);
  assert.equal(tree.filter(node => node.props.label).length, 0);
});

test('failed-refresh preview does not keep a cached live flag after its heartbeat expires', () => {
  const tree=render({attendanceActive:true,trackingActive:true,trackingEnabled:true,status:'live',
    heartbeatAt:'2026-12-02T04:50:00Z',capturedAt:'2026-12-02T04:50:00Z',runtimeState:'tracking'});
  assert.equal(card(tree,'Tracking'),'GPS offline');
});
