import { constellations } from './orbit-layout.mjs';
self.onmessage = (e) => self.postMessage(constellations(e.data));
