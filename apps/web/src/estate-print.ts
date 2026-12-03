const specialCharacters: Record<string,string>={"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"};
export const escapeEstateText=(text:string)=>text.replace(/[&<>"']/g,(character)=>specialCharacters[character]);

export function printableEstateDocument(title:string,body:string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>${escapeEstateText(title)}</title>
    <style>
      @page{margin:.65in}body{max-width:7.5in;margin:1rem auto;font:11pt/1.45 system-ui,sans-serif;color:#111}
      h1{font-size:19pt}h2{font-size:13pt;margin-top:1.15rem}p,li{margin:.45em 0}
      section{break-inside:avoid}.free-text{white-space:pre-wrap;overflow-wrap:anywhere}
      @media print{body{margin:0;max-width:none}}
    </style></head><body><h1>${escapeEstateText(title)}</h1>${body}</body></html>`;
}
