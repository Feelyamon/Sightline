'use strict';
// PP-OCRv4 recognition only. The model and dictionary ship with the client.
const path = require('node:path');
const fs = require('node:fs');
let loaded;
async function load() {
  const ort = require('onnxruntime-node');
  const dir = path.join(path.dirname(require.resolve('@gutenye/ocr-models/node')), 'assets');
  const keys = ['', ...fs.readFileSync(path.join(dir,'ppocr_keys_v1.txt'),'utf8').trimEnd().split(/\r?\n/), ' '];
  const session = await ort.InferenceSession.create(
    fs.readFileSync(path.join(dir,'ch_PP-OCRv4_rec_infer.onnx')),
    {intraOpNumThreads:2, executionProviders:['cpu']});
  return {ort,session,keys};
}

function decode({data,dims},keys) {
  const classes=dims[2];
  if (classes!==keys.length) throw Error('OCR dictionary mismatch');
  let name='',prev=0;
  for(let i=0;i<data.length;i+=classes) {
    let best=0;
    for(let j=1;j<classes;j++) if(data[i+j]>data[i+best]) best=j;
    if(best && best!==prev) name+=keys[best];
    prev=best;
  }
  name=name.normalize('NFC').trim();
  return name.length<=70 && /[\p{L}\p{N}]/u.test(name) ? name : '';
}

async function recognize(rows,plane,stride,active) {
  if(!rows.length) return;
  const {ort,session,keys}=await (loaded ??= load());
  for(const row of rows) {
    if(!active()) return;
    const xs=row.mask.map(i=>i%298);
    const start=Math.min(...xs)-2,end=Math.max(...xs)+3;
    const scale=2.5, width=Math.ceil((end-start)*scale), size=width*48;
    const data=new Float32Array(size*3);
    for(let i=0;i<size;i++) {
      const x=start+Math.floor(i%width/scale);
      const y=Math.floor(Math.floor(i/width)/scale)-10;
      const v=plane[(row.y+y-200)*stride+row.x+x];
      data[i]=data[i+size]=data[i+size*2]=Math.max(-1,Math.min(1,(v-130)/90));
    }
    const input=new ort.Tensor('float32',data,[1,3,48,width]);
    const result=await session.run({[session.inputNames[0]]:input});
    row.primary=decode(result[session.outputNames[0]],keys);
  }
}
module.exports={recognize,decode};
