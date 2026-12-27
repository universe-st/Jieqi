import pkg from '../package.json';

/** Kept in lockstep with package.json — asserted by test/app-version.test.ts. */
export const APP_VERSION: string = pkg.version;
