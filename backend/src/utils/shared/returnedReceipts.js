export function readReturnedReceipts(raw) {
  if(raw == null)return {availability:'unavailable',value:null};
  try {
    if(typeof raw !== 'string' || Buffer.byteLength(raw)>65536)throw new Error('size');
    const r=JSON.parse(raw);
    if(r?.version!==1 || r.policy!=='bounded-enforce-v1' || !['returned_set_complete','partial_or_unknown'].includes(r.completeness) || !Array.isArray(r.receipts) || r.receipts.length>50)throw new Error('shape');
    if(r.receipts.some(x=>!x || typeof x!=='object' || (x.availability!=='malformed' && (typeof x.name!=='string'||!Object.hasOwn(x,'output')))))throw new Error('receipt');
    const processed=processReturnedReceipts(r.receipts.filter(x=>x.availability!=='malformed').map(x=>({name:x.name,callId:x.callId,arguments:x.input,response:x.output})),null);
    const degraded=r.receipts.some(x=>x.availability==='malformed') || processed.contentDisposition!=='unchanged';
    const complete=r.completeness==='returned_set_complete' && r.rowCoverage==='returned_set_complete' && r.contentDisposition==='unchanged' && !degraded;
    return {availability:'available',value:{...processed,
      rowCoverage:r.rowCoverage==='returned_set_complete'&&!r.receipts.some(x=>x.availability==='malformed')?'returned_set_complete':'partial_or_unknown',
      contentDisposition:processed.contentDisposition!=='unchanged'?processed.contentDisposition:['omitted','transformed','unchanged'].includes(r.contentDisposition)?r.contentDisposition:'unknown',
      completeness:complete?'returned_set_complete':'partial_or_unknown'}};
  } catch { return {availability:'invalid',value:null}; }
}
