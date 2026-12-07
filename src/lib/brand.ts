/**
 * The app's display name, split for the two-tone wordmark (include any space in `first`).
 * The desktop name also lives in electron-builder.config.cjs, electron/main.ts and the release workflow.
 */
export const BRAND = { first: "Block", second: "cast" } as const;
export const APP_NAME = BRAND.first + BRAND.second;
