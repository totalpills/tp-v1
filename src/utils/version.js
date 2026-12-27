export const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? String(__APP_VERSION__) : 'dev';
export const APP_BUILD = typeof __APP_BUILD__ !== 'undefined' ? String(__APP_BUILD__) : '';

export const APP_VERSION_LABEL = APP_VERSION === 'dev'
  ? (APP_BUILD ? `dev (${APP_BUILD})` : 'dev')
  : (APP_BUILD ? `v${APP_VERSION} (${APP_BUILD})` : `v${APP_VERSION}`);
