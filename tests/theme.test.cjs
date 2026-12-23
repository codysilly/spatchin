'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const script=readFileSync('theme.js','utf8');
const css=readFileSync('theme.css','utf8');

function setup(saved,blocked=false){
  const root={dataset:{}};
  const attrs={};
  const callbacks={};
  const button={setAttribute:(key,val)=>{attrs[key]=val;},addEventListener:(name,fn)=>{callbacks[name]=fn;}};
  const document={documentElement:root,querySelector:()=>button,addEventListener:(name,fn)=>{callbacks[name]=fn;}};
  const localStorage={getItem:key=>{assert.equal(key,'spatchin-theme');if(blocked)throw Error('blocked');return saved;},setItem:(key,val)=>{assert.equal(key,'spatchin-theme');if(blocked)throw Error('blocked');saved=val;}};
  // No fetch, reload, timers, or dashboard callbacks are provided.
  vm.runInNewContext(script,{document,localStorage});
  const beforePaint=root.dataset.theme;
  callbacks.DOMContentLoaded();
  return {root,attrs,button,beforePaint,click:callbacks.click,saved:()=>saved};
}

test('startup defaults dark, reads a valid stored mode before DOM ready and persists switching',()=>{
  for(const value of [null,'invalid','dark','light']){
    const theme=setup(value);
    const expected=value==='light'?'light':'dark';
    assert.equal(theme.beforePaint,expected);
    assert.equal(theme.attrs['aria-pressed'],String(expected==='light'));
    theme.click();
    assert.equal(theme.root.dataset.theme,expected==='light'?'dark':'light');
    assert.equal(theme.saved(),theme.root.dataset.theme);
    theme.click();
    assert.equal(theme.root.dataset.theme,expected);
  }
});

test('storage errors do not disable switching',()=>{
  const theme=setup('light',true);
  assert.equal(theme.beforePaint,'dark');
  theme.click();
  assert.equal(theme.root.dataset.theme,'light');
  theme.click();
  assert.equal(theme.root.dataset.theme,'dark');
});

function luminance(hex){
  const rgb=hex.match(/../g).map(channel=>parseInt(channel,16)/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
  return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722;
}
test('light text and status tokens contrast with each primary surface',()=>{
  const value=token=>css.match(new RegExp('--'+token+': #([a-f0-9]{6});'))[1];
  for(const token of ['text','muted','blue','amber','green','red','flight-vfr','flight-mvfr','flight-ifr','flight-lifr']){
    for(const background of [value('bg'),value('panel'),value('panel2'),value('ui15-card-hover')]){
      const a=luminance(value(token)),b=luminance(background);
      assert.ok((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)>=4.5,token+' against #'+background);
    }
  }
});
