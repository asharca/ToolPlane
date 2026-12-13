/** Pi SDK installed in every Agent sandbox and written to new revisions, sessions and packages. */
export const PI_SDK_VERSION = "1.5.2";
/** Session-sandbox path of the SDK tree; the installer accepts only this target. */
export const PI_SDK_RUNTIME_DIRECTORY = `/workspace/.toolplane/runtime-packages/pi-sdk-${PI_SDK_VERSION}`;
/** Earlier pins whose revisions, sessions and package captures continue on PI_SDK_VERSION. */
export const LEGACY_PI_SDK_VERSIONS = ["0.87.1"] as const;
export const PI_SDK_VERSIONS = [
  PI_SDK_VERSION,
  ...LEGACY_PI_SDK_VERSIONS,
] as const;
/**
 * Credential-free, dependency-only image (pinned SDK and debugpy) for package
 * capture, preflight, SDK/debugpy export and isolated evaluation. Trusted
 * scripts always arrive from the app over stdin. Published from the Dockerfile
 * `pi-package-capture` target in the existing app package, preserving its pull
 * permissions; resolve it with ensureRuntimeImage and run the returned ID.
 * Bump rN for dependency/export changes: daemons keep a pulled tag forever.
 */
export const PI_RUNTIME_IMAGE =
  "ghcr.io/asharca/toolplane:pi-capture-1.5.2-debugpy-1.8.17-r1";

export function isSupportedPiVersion(version: unknown): boolean {
  return (PI_SDK_VERSIONS as readonly unknown[]).includes(version);
}
