import {markdownSource} from './preview-source.mjs';

// Only a document-level H1/H2 starts the appendix. Parser tokens exclude
// headings inside code, quotes and list items, including Setext headings.
export function appendixTokenIndex(tokens) {
  return tokens.findIndex((token,index)=>{
    if(token.type!=='heading_open'||token.level!==0||!['h1','h2'].includes(token.tag))return false;
    const inline=tokens[index+1];
    const title=(inline?.children||[]).filter(t=>['text','code_inline'].includes(t.type)).map(t=>t.content).join('') || inline?.content || '';
    return /^append(?:ix|ices)(?:$|[\s:—–.\-])/i.test(title.trim());
  });
}
export function entrySections(markdown,raw) {
  const {body,from}=markdownSource(raw),tokens=markdown.parse(body,{}),index=appendixTokenIndex(tokens);
  if(index<0)return {main:body,appendix:'',exists:false,from:raw.length,index};
  const starts=[0];for(let i=0;i<body.length;i++)if(body[i]==='\n')starts.push(i+1);
  const at=starts[tokens[index].map[0]]??body.length;
  return {main:body.slice(0,at),appendix:body.slice(at),exists:true,from:from+at,index};
}
export function appendEntryText(markdown,raw,text,{appendix=false}={}) {
  const parts=entrySections(markdown,raw),value=String(text);
  if(!appendix && parts.exists)return raw.slice(0,parts.from).trimEnd()+'\n\n'+value+'\n\n'+raw.slice(parts.from);
  const next=raw.trimEnd()+'\n\n'+(appendix&&!parts.exists?'## Appendix\n\n':'')+value+'\n';
  if(appendix&&!entrySections(markdown,next).exists){const error=new Error('Finish any unclosed Markdown code block before adding an appendix.');error.status=422;throw error;}
  return next;
}
export function entryWordCount(text) { return String(text).trim().split(/\s+/u).filter(Boolean).length; }

export function renderEntrySections(markdown,tokens,{placeholder=true}={}) {
  const at=appendixTokenIndex(tokens),render=list=>markdown.renderer.render(list,markdown.options,{});
  if(at<0)return render(tokens)+(placeholder?'<details class="entry-appendix"><summary>Appendix</summary><div class="entry-appendix-content"><p class="appendix-empty">No appendix yet.</p></div></details>':'');
  const inline=tokens[at+1];
  const title=(inline?.children||[]).filter(t=>['text','code_inline'].includes(t.type)).map(t=>t.content).join('') || inline?.content || '';
  // An unqualified heading is represented by the disclosure label. Named
  // appendices retain their headings and original preview-source offsets.
  const start=/^append(?:ix|ices)$/i.test(title.trim())?at+3:at;
  return render(tokens.slice(0,at))+'<details class="entry-appendix"><summary>Appendix</summary><div class="entry-appendix-content">'+render(tokens.slice(start))+'</div></details>';
}
