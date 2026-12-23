/**
 * Which Pinterest API host to call.
 *
 * An app on Pinterest TRIAL access may not create Pins on production —
 * live error 2026-12-17, code 29: "Apps with Trial access may not create Pins
 * in production https://api.pinterest.com - use API Sandbox
 * https://api-sandbox.pinterest.com instead." Sandbox and production tokens
 * are NOT interchangeable (Pinterest sandbox docs), so the WHOLE flow — token
 * exchange, refresh, boards, Pins, profile, analytics — must use one host.
 *
 * Default = SANDBOX while the app is on Trial. After Pinterest grants Standard
 * access, set PINTEREST_API_ENV=production on web AND worker; every Pinterest
 * channel must then reconnect (its sandbox token stops working). Sandbox Pins
 * and boards are visible only to their creator.
 */
export function pinterestApiBase(): string {
  return isPinterestSandbox() ? "https://api-sandbox.pinterest.com" : "https://api.pinterest.com";
}

/** True while Pins go to Pinterest's test environment, where nobody but their creator can see them. */
export function isPinterestSandbox(): boolean {
  return process.env.PINTEREST_API_ENV !== "production";
}

/** PostTarget.metadata key on a Pin made in the sandbox: "published", but not public. */
export const PINTEREST_SANDBOX_KEY = "pinterestSandbox";
