import type { ExpoConfig } from 'expo/config';

// Phase 1: a single development configuration.
// Phase 4 adds per-gym build configuration (apps/member/tenants/<slug>/) selected by
// APP_TENANT, so each gym gets its own name, icon, splash and bundle IDs (TD-010).
const config: ExpoConfig = {
  name: 'Gym Member (dev)',
  slug: 'gym-member',
  scheme: 'gymmember',
  version: '0.0.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  ios: { supportsTablet: false },
  android: {},
};

export default config;
