'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync,existsSync}=require('node:fs');
const config=readFileSync('_config.yml','utf8');
const homepage=readFileSync('index.html','utf8');
test('Jekyll publishes root dashboard while excluding synthetic/private staging code',()=>{
 assert.equal(existsSync('.nojekyll'),false);
 assert.match(config,/^exclude:\s*$/m);
 for(const path of ['dashboard','preview','staging'])assert.match(config,new RegExp('^\\s*- '+path+'\\s*$','m'));
 assert.doesNotMatch(config,/^\s*- index\.html\s*$/m);
 assert.doesNotMatch(config,/^include:/m);
});
test('public homepage shows full dashboard with owner-approved WIP banner',()=>{
 assert.match(homepage,/<div class="wip-banner" role="note"><span>WORK IN PROGRESS<\/span><button type="button" data-wip-dismiss/);
 assert.match(homepage,/aria-label="Dismiss work in progress banner"/);
 assert.match(homepage,/src="app\.js"/);
 assert.match(homepage,/src="scan\.js"/);
 assert.match(readFileSync('app.js','utf8'),/import\('\.\/notam-snapshots\.js'\)/);
 assert.doesNotMatch(homepage,/src="notam-snapshots\.js"/);
 assert.doesNotMatch(homepage,/Not cleared for takeoff/);
});
