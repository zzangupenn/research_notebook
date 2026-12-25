import React from 'react';

export function JournalIcon({ size = 20, strokeWidth = 1.6, ...props }) {
  return <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" {...props}>
    <rect x="4.4" y="2" width="17.6" height="20" rx="2.4"/>
    <path d="M8 2.5v19M2 7h3.5M2 12h3.5M2 17h3.5"/>
    <path d="M12.6 6.4h4.8M13.65 6.4v4l-2.55 4.6.25 1.45h7.3l.25-1.45-2.55-4.6v-4M12.35 13.8h5.3"/>
  </svg>;
}
