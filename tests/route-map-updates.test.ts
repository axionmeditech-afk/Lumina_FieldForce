import assert from 'node:assert/strict';
import test from 'node:test';
import { screenHarness } from './helpers/screen-harness';
import { formatDuration, haversineMetres } from '../lib/field-tracking/geo';
import { splitTrackedRoute } from '../lib/field-tracking/route-gaps';

test('unchanged map props do not resend the route to WebView while real point updates still do', () => {
  const h = screenHarness('lib/field-tracking/components/RouteMap.tsx', 'RouteMap', '  return (\n    <View style={styles.frame}', 'webRef,setRendererStatus,payload', {
    memoized: true, adapters: {
      'react-native-webview': 'WebView', '../config': { fieldTrackingConfig: { osmTileUrl: 'https://tiles.invalid/{z}/{x}/{y}' } },
      '../geo': { formatDuration, haversineMetres }, '../route-gaps': { splitTrackedRoute },
    },
  });
  h.props.points = []; h.render();
  const messages:string[] = [];
  h.panel.webRef.current = { postMessage: (message:string) => messages.push(message) };
  h.panel.setRendererStatus('ready'); h.render(); h.effects();
  assert.equal(messages.length, 1);
  for(let tick=0;tick<5;tick++) { h.render(); h.effects(); }
  assert.equal(messages.length, 1, 'Display-only parent renders must not serialize/send identical map state');
  h.props.points = [{ latitude: 23, longitude: 72, routeEligible: true, capturedAt: '2026-12-02T04:00:00Z', sessionId: 'fixture', sequence: 1 }];
  h.render(); h.effects();
  assert.equal(messages.length, 2);
  assert.equal(JSON.parse(messages[1]).payload.position.latitude, 23);
  h.props.points = [...h.props.points,
    {...h.props.points[0],sequence:2,latitude:91},
    {...h.props.points[0],sequence:3,latitude:24,mocked:true},
    {...h.props.points[0],sequence:4,latitude:25,accuracy:200}];
  h.render();h.effects();
  assert.equal(h.panel.payload.position.latitude,23,'invalid, mocked and inaccurate fixes cannot move the map pointer');
  h.props.points=[h.props.points[1]];h.props.matchedRouteSource='self-hosted-valhalla';
  h.props.matchedRoute=[{latitude:23,longitude:72},{latitude:24,longitude:72}];
  h.render();assert.equal(h.panel.payload.position,null);
  assert.equal(h.panel.payload.travelledRoute.length,0,'matched geometry alone is not captured travel evidence');
});
