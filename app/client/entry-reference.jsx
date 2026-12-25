import React, {useEffect, useRef, useState} from 'react';

export function EntryReferenceBadge({code, label = 'entry number'}) {
  const [feedback,setFeedback]=useState('');
  const timer=useRef(),active=useRef(false),currentCode=useRef(code);
  currentCode.current=code;
  useEffect(()=>{active.current=true;return()=>{active.current=false;clearTimeout(timer.current);};},[]);
  useEffect(()=>{clearTimeout(timer.current);setFeedback('');},[code]);

  async function copy(event) {
    event.stopPropagation();
    let message;
    try {
      await navigator.clipboard.writeText(code);
      message='Copied';
    } catch {
      message='Copy failed';
    }
    if(!active.current||currentCode.current!==code)return;
    clearTimeout(timer.current);
    setFeedback(message);
    timer.current=setTimeout(()=>setFeedback(''),2200);
  }

  return <button type="button" className="entry-reference entry-reference-copy" aria-label={`Copy ${label} ${code}`} title={feedback||`Copy ${code}`} onClick={copy}>
    <code>{code}</code>
    <span className="entry-reference-feedback" role="status" aria-live="polite">{feedback}</span>
  </button>;
}
