import assert from 'node:assert/strict';
import test from 'node:test';
import { screenHarness, nodes } from './helpers/screen-harness';

const text = (tree:any):string => typeof tree==='string' ? tree : Array.isArray(tree) ? tree.map(text).join(' ') : tree?.children ? text(tree.children) : '';
test('attendance location evidence is collapsed until requested and stays accessible without fetching GPS',()=>{
  const h=screenHarness('components/AttendanceLocationDetails.tsx','AttendanceLocationDetails','  return <View','expanded');
  Object.assign(h.props,{evidence:'Fixture accuracy evidence',savedLocation:'fixture saved fix'});
  let tree=h.render();assert.doesNotMatch(text(tree),/Fixture accuracy|fixture saved fix/);
  const action=nodes(tree).find(n=>n.props.accessibilityLabel==='Location details');
  assert.equal(action.props.accessibilityState.expanded,false);action.props.onPress();
  tree=h.render();assert.match(text(tree),/Fixture accuracy evidence/);assert.match(text(tree),/Last saved GPS/);
  assert.match(text(tree),/fresh location before saving/);
  nodes(tree).find(n=>n.props.accessibilityLabel==='Location details').props.onPress();assert.doesNotMatch(text(h.render()),/fixture saved fix/);
});
test('empty location diagnostics show a waiting state instead of claiming a fix exists',()=>{
  const h=screenHarness('components/AttendanceLocationDetails.tsx','AttendanceLocationDetails','  return <View','expanded');
  Object.assign(h.props,{evidence:'',savedLocation:null});
  nodes(h.render()).find(n=>n.props.accessibilityLabel==='Location details').props.onPress();
  assert.match(text(h.render()),/Waiting for current location evidence/);assert.doesNotMatch(text(h.render()),/Last saved GPS/);
});
