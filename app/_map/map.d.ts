import type * as Leaflet from 'leaflet';
import type { Me } from './MapApp';
export function start(L: typeof Leaflet, me: Me): () => void;
