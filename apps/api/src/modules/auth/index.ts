import type { DatabaseClient } from '@gym/db';
import { createAuth, type Auth, type AuthSurface } from './auth';
import type { AuthRouteDeps } from './auth.routes';
import { createPasswordHasher, type PasswordHasher } from './password';

export const CLIENT_IP_HEADER = 'x-gym-client-ip';

export interface AuthSetup {
  db: DatabaseClient;
  secret: string;
  baseURL: string;
  appTrustedOrigins: string[];
  platformTrustedOrigins: string[];
  secureCookies?: boolean;
  passwordHasher?: PasswordHasher;
}

/** Builds both auth surfaces and the dependencies for registerAuthRoutes. */
export function setupAuth(setup: AuthSetup): AuthRouteDeps {
  const passwordHasher = setup.passwordHasher ?? createPasswordHasher();
  const make = (surface: AuthSurface, trustedOrigins: string[]): Auth =>
    createAuth({
      db: setup.db,
      surface,
      secret: setup.secret,
      baseURL: setup.baseURL,
      trustedOrigins,
      passwordHasher,
      clientIpHeader: CLIENT_IP_HEADER,
      secureCookies: setup.secureCookies ?? true,
    });
  return {
    db: setup.db,
    auths: {
      app: make('app', setup.appTrustedOrigins),
      platform: make('platform', setup.platformTrustedOrigins),
    },
    clientIpHeader: CLIENT_IP_HEADER,
    baseURL: setup.baseURL,
  };
}
