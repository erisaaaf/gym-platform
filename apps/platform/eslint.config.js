import { base } from '@gym/config/eslint/base';
import nextVitals from 'eslint-config-next/core-web-vitals';

// Next's config first; our shared TypeScript rules (and parser) last so they take precedence.
const config = [...nextVitals, ...base];

export default config;
