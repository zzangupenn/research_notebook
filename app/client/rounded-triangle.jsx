import React from 'react';

export function RoundedTriangle({ size = 20, strokeWidth = 1.6, ...props }) {
  return <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" {...props}>
    <path d="M9.4 2.8a3 3 0 0 1 5.2 0l9.1 15.8a3 3 0 0 1-2.6 4.5H2.9a3 3 0 0 1-2.6-4.5Z"/>
  </svg>;
}
