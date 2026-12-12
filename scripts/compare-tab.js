'use strict';
const {spawnSync}=require('node:child_process');
const {readTable}=require('./scoreboard-layout');
function load(path) {
  if(!/^[a-z]:[\\/].+\.(png|jpe?g)$/i.test(path) || fs.lstatSync(path).isSymbolicLink() ||
      fs.statSync(path).size>16*1024*1024) throw Error('Expected a local screenshot');
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Drawing
    $b=[Drawing.Bitmap]::new($env:TAB_FILE)
    try {
      if($b.Width -gt 1920 -or $b.Height -gt 1080){throw 'Unsupported resolution'}
      $d=$b.LockBits([Drawing.Rectangle]::new(0,0,$b.Width,$b.Height),'ReadOnly','Format32bppArgb')
      try {
        $raw=[byte[]]::new($d.Stride*$b.Height)
        [Runtime.InteropServices.Marshal]::Copy($d.Scan0,$raw,0,$raw.Length)
        $out=[IO.BinaryWriter]::new([Console]::OpenStandardOutput())
        $out.Write([int]$b.Width)
        $out.Write([int]$b.Height)
        $out.Write($raw)
        $out.Flush()
      } finally { $b.UnlockBits($d) }
    } finally { $b.Dispose() }`],{env:{...process.env,TAB_FILE:path},maxBuffer:10*1024*1024,windowsHide:true});
  if(result.status!==0) throw Error('Cannot read local image');
  const buf=result.stdout;
  return readTable({width:buf.readInt32LE(0),height:buf.readInt32LE(4),pixels:buf.subarray(8)});
}
const fs=require('node:fs');
const {trackTable,labelRows}=require('./scoreboard-layout');
const [first,second,self]=process.argv.slice(2);
if(!first || !second) throw Error('Usage: node scripts/compare-tab.js first.png second.png [self < words.json]');
const track=trackTable();
const a=load(first), b=load(second);
if(!a || !b) throw Error('Expected two 1080p scoreboards');
track(a);
const {matches,added}=track(b);
const report={first:a.rows.length, second:b.rows.length, matched:matches.length, newRows:added.length};
if(self) {
  const words=JSON.parse(fs.readFileSync(0,'utf8').replace(/^\uFEFF/,''));
  const left=labelRows(a,words[0],self), right=labelRows(b,words[1],self);
  if(!left || !right || !matches.some(({from,to})=>left.get(from).candidate.split(' ').includes(self) &&
      right.get(to).candidate.split(' ').includes(self))) throw Error('Cannot confirm own row');
  report.allies=[...right.values()].filter(r=>r.side==='ally').length;
  report.enemies=b.rows.length-report.allies;
  report.repeatedText=matches.filter(({from,to})=>{
    const x=left.get(from), y=right.get(to);
    return x.side===y.side && x.candidate && x.candidate===y.candidate;
  }).length;
}
console.log(report);
