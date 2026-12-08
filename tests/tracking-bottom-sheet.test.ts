import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { nodes } from './helpers/screen-harness';

function harness() {
  const slots:any[]=[]; let cursor=0;
  const animations:number[]=[], pending:(()=>void)[]=[];
  class Value { constructor(public value:number){} setValue(n:number){this.value=n;} stopAnimation(fn:(n:number)=>void){fn(this.value);} }
  const hooks={
    createElement:(type:any,props:any,...children:any[])=>({type,props:props||{},children}),
    useState:(initial:any)=>{const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;
      return [slots[i],(value:any)=>{slots[i]=value;}];},
    useCallback:(fn:any)=>fn,useMemo:(fn:any)=>fn(),
    useEffect:(fn:()=>void,deps:any[])=>{const i=cursor++;if(!slots[i]||deps.some((d,j)=>d!==slots[i][j])) {slots[i]=deps;pending.push(fn);}},
  };
  const native={useWindowDimensions:()=>({height:800}),StyleSheet:{create:(s:any)=>s},
    Animated:{Value,View:'AnimatedView',ScrollView:'ScrollView',spring:(value:Value,options:any)=>({start:()=>{animations.push(options.toValue);value.setValue(options.toValue);}})},
    PanResponder:{create:(handlers:any)=>({panHandlers:handlers})},Pressable:'Pressable',View:'View',Text:'Text'};
  const module={exports:{} as any};
  runInNewContext(transformSync(readFileSync('lib/field-tracking/components/BottomSheet.tsx','utf8'),{loader:'tsx',format:'cjs',jsx:'transform'}).code,{
    module,exports:module.exports,React:hooks,require:(name:string)=>name==='react'?hooks:name==='react-native'?native:{palette:{}},
  });
  return {animations,render:(props:any={})=>{cursor=0;const tree=module.exports.BottomSheet({title:'Details',children:[],...props});while(pending.length)pending.shift()!();return tree;}};
}

test('controlled sheet opens from a date request and toggles back through its accessible handle',()=>{
  const h=harness(); let expanded=false;
  const props=()=>({expanded,onExpandedChange:(value:boolean)=>{expanded=value;},compact:true});
  h.render(props()); assert(h.animations.at(-1)!>0);
  expanded=true; const tree=h.render(props()); assert.equal(h.animations.at(-1),0);
  const handle=nodes(tree).find(n=>n.type==='Pressable');
  assert.equal(handle.props.accessibilityState.expanded,true);
  handle.props.onPress(); assert.equal(expanded,false);
  h.render(props()); assert(h.animations.at(-1)!>0);
});

test('sheet remains within the map container after a smaller available height',()=>{
  const h=harness(); const tree=h.render({expanded:true,availableHeight:320,collapsedHeight:260,compact:true});
  assert.equal(tree.props.style.at(-1).height,320);
  assert.equal(h.animations.at(-1),0);
  const next=h.render({expanded:false,availableHeight:300,collapsedHeight:260});
  assert.equal(next.props.style.at(-1).height,300);
  assert.equal(h.animations.at(-1),40);
});

test('existing uncontrolled sheets still open and collapse without new props',()=>{
  const h=harness(); let tree=h.render();
  assert.equal(nodes(tree).find(n=>n.type==='Pressable').props.accessibilityLabel,'Expand details');
  nodes(tree).find(n=>n.type==='Pressable').props.onPress();
  tree=h.render(); assert.equal(h.animations.at(-1),0);
  assert.equal(nodes(tree).find(n=>n.type==='Pressable').props.accessibilityLabel,'Collapse details');
});
