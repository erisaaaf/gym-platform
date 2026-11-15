import { z } from 'zod';

const schema = z.object({ apiUrl: z.url() });

/** Validated app configuration. EXPO_PUBLIC_* values are inlined at build time. */
export const appConfig = schema.parse({ apiUrl: process.env.EXPO_PUBLIC_API_URL });
