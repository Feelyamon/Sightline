'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

module.exports = async function buildTab() {
  const appDir=path.resolve(__dirname,'..');
  const root = path.join(process.env['ProgramFiles(x86)'], 'Windows Kits', '10', 'UnionMetadata');
  const sdk = fs.readdirSync(root).filter(v => /^10\.0\.\d+\.0$/.test(v))
    .sort((a,b) => +b.split('.')[2] - +a.split('.')[2])
    .map(v => path.join(root,v,'Windows.winmd')).find(f => fs.existsSync(f));
  if (!sdk) throw Error('Windows SDK metadata required');
  fs.mkdirSync(path.join(appDir,'dist/native'),{ recursive:true });
  const compiler = path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  execFileSync(compiler,['/nologo','/target:exe','/platform:x64','/optimize+',
    '/out:'+path.join(appDir,'dist/native/SightlineTab.exe'),'/r:'+sdk,'/r:System.Runtime.dll',
    '/r:System.Runtime.WindowsRuntime.dll','/r:System.Runtime.InteropServices.WindowsRuntime.dll',
    path.join(appDir,'scripts/SightlineTab.cs')],{cwd:appDir,windowsHide:true,stdio:'inherit'});
};
