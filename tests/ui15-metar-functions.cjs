'use strict';
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const source=readFileSync(join(__dirname,'..','app.js'),'utf8');
const start=source.indexOf('const BASE_FONT_SIZE=');
const end=source.indexOf('function metarBadge(',start);
if(start<0||end<0)throw new Error('UI15 pure function boundary missing');
module.exports=vm.runInNewContext(source.slice(start,end)+'\n({BASE_FONT_SIZE,MIN_FONT_SIZE,splitMetarDisplay,fitMetarBody})');
